import { createApp } from 'vue';
import BigScreen from './views/BigScreen.vue';
import './screen.css';

/**
 * 监控大屏入口（与 main.js 并列的第二入口）。
 *
 * 只挂 BigScreen，不引入 App.vue：没有侧栏、没有顶栏、没有菜单、没有 hash 路由 ——
 * 大屏是独立页面，直接访问 `/screen.html` 即可。
 */
createApp(BigScreen).mount('#screen');
