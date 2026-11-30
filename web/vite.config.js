import { defineConfig } from 'vite';
import vue from '@vitejs/plugin-vue';

/**
 * 前端构建配置：产物进 web/dist，由后端 Fastify 静态托管；
 * dev 模式把接口代理到后端 18796。
 */
export default defineConfig({
    plugins: [vue()],
    build: {
        outDir: 'dist',
        emptyOutDir: true
    },
    server: {
        port: 5180,
        proxy: {
            '/api': 'http://127.0.0.1:18796',
            '/healthz': 'http://127.0.0.1:18796'
        }
    }
});