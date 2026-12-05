import assert from 'node:assert/strict';
import vm from 'node:vm';
import { test } from 'node:test';
import { prepareReleaseAsset } from '../tools/release-assets.mjs';

test('minifies classic scripts without breaking their public globals or adding maps or eval', async () => {
  const source = Buffer.from(`
    // Private development comment.
    function captureResult(value) { return { sequence: value + 1 }; }
    globalThis.jshotzCaptureResult = captureResult;
  `);
  const output = (await prepareReleaseAsset('content.js', source)).toString('utf8');
  assert.ok(output.length < source.length);
  assert.ok(!output.includes('Private development comment'));
  assert.ok(!output.includes('sourceMappingURL'));
  assert.ok(!/\beval\s*\(|new Function\s*\(/.test(output));
  const context = vm.createContext({});
  vm.runInContext(output, context);
  assert.equal(context.jshotzCaptureResult(6).sequence, 7);
});

test('keeps module exports, serialized injection functions, and legal notices intact', async () => {
  const output = (await prepareReleaseAsset('page-fields.js', Buffer.from(`
    /*! Copyright Example; MIT license */
    export function collectPageValue() {
      const pageValue = document.querySelector('#value').textContent;
      return { value: pageValue };
    }
  `))).toString('utf8');
  const module = await import(`data:text/javascript;base64,${Buffer.from(output).toString('base64')}`);
  const injected = vm.runInNewContext(`(${module.collectPageValue.toString()})()`, {
    document: { querySelector: () => ({ textContent: 'captured value' }) }
  });
  assert.equal(injected.value, 'captured value');
  assert.ok(output.includes('Copyright Example; MIT license'));
});

test('minifies CSS without modifying binary runtime assets', async () => {
  const css = Buffer.from('/* Development comment */\n.status { color: #ffffff; margin: 0px 0px 0px 0px; }\n');
  const output = await prepareReleaseAsset('popup.css', css);
  assert.ok(output.length < css.length);
  assert.ok(!output.toString('utf8').includes('Development comment'));
  const icon = Buffer.from([137, 80, 78, 71, 0, 255]);
  assert.deepEqual(await prepareReleaseAsset('icons/icon-16.png', icon), icon);
});
