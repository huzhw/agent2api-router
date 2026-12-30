import { createApp } from 'vue';
import ChainScreen from './views/ChainScreen.vue';
import './screen.css';

/**
 * 链路大屏入口（独立第二页面，与管理台 index.html、监控大屏 screen.html 并列）。
 *
 * 只挂 ChainScreen，不引入 App.vue：没有侧栏、没有顶栏、没有菜单 ——
 * 直接访问 `/chain-screen.html` 即可，页面只保留实时链路与可用渠道。
 */
createApp(ChainScreen).mount('#chain-screen');
