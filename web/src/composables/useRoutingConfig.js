import { computed, ref } from 'vue';
import { fetchConfig, saveConfig } from '../api.js';

/** 深拷贝：页面里改表单不能碰原始快照。 */
function clone(value) {
    return JSON.parse(JSON.stringify(value ?? null));
}

/**
 * 配置页共用逻辑：装载、脏检查、保存、乐观锁错误处理。
 *
 * @param {Function} pick 从完整 routing 里取出本页负责的片段（保存时作为 patch）
 * @param {Function} diff 计算脏项数量（不传时只判「有/没有改动」）
 */
export function useRoutingConfig({ pick, diff }) {
    const routing = ref({});
    const original = ref({});
    const revision = ref(null);
    const source = ref('mysql');
    const db = ref(null);
    const loading = ref(false);
    const saving = ref(false);
    const error = ref('');
    const savedAt = ref(0);
    const loaded = ref(false);

    const dirtyCount = computed(() => {
        if (!loaded.value) {
            return 0;
        }
        if (diff) {
            return diff(routing.value, original.value);
        }
        return JSON.stringify(pick(routing.value)) === JSON.stringify(pick(original.value)) ? 0 : 1;
    });

    /** 把接口返回的完整配置灌进页面状态（装载与保存成功共用）。 */
    function apply(payload) {
        const next = payload?.routing ?? {};
        routing.value = clone(next);
        original.value = clone(next);
        revision.value = payload?.db?.revision ?? null;
        source.value = payload?.source === 'mysql' ? 'mysql' : 'file';
        db.value = payload?.db ?? null;
        loaded.value = true;
    }

    /** 读库并刷新页面（数据库恢复时后端会自动切回 mysql 真源）。 */
    async function refresh() {
        loading.value = true;
        error.value = '';
        try {
            apply(await fetchConfig());
        } catch (e) {
            error.value = e.message || String(e);
        } finally {
            loading.value = false;
        }
    }

    /** 还原到最近一次装载/保存的值。 */
    function reset() {
        routing.value = clone(original.value);
        error.value = '';
    }

    /** 保存本页负责的片段；409 提示刷新，503 显示数据库原话。 */
    async function save() {
        saving.value = true;
        error.value = '';
        try {
            const payload = await saveConfig(pick(routing.value), revision.value);
            apply(payload);
            savedAt.value = Date.now();
            return true;
        } catch (e) {
            if (e.status === 409) {
                error.value = '别处已经改过配置，点「刷新」拿最新值再改';
            } else {
                error.value = e.message || String(e);
            }
            return false;
        } finally {
            saving.value = false;
        }
    }

    return {
        routing,
        original,
        revision,
        source,
        db,
        loading,
        saving,
        error,
        savedAt,
        loaded,
        dirtyCount,
        refresh,
        reset,
        save
    };
}
