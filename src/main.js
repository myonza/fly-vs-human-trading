/**
 * 浏览器入口。index.html 通过 <script type="module" src="src/main.js"> 加载本文件。
 * 测试和无头脚本直接引用 app.js 与 session.js，不经过本文件。
 */
import { startApp } from './app.js';

startApp({ doc: document });
