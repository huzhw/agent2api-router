import { ref } from 'vue';

/**
 * 渠道导航栏的共享状态。
 *
 * 折叠状态放在模块级（不是组件内每实例一份），
 * 这样切到别的页再回来，左栏保持折叠/展开，跟「设置」页二级导航的手感一致。
 */
export const railCollapsed = ref(false);
