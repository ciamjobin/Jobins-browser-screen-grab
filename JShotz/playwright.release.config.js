import path from 'node:path';
import config from './playwright.config.js';

process.env.JSHOTZ_EXTENSION_DIR = path.join('dist', 'chrome-edge');
export default config;
