<script lang="ts">
    import { onMount } from 'svelte';
    import { IntersectionObserverManager } from '$lib/utils/observers';
    import { reactionsStore, type ReactionSummary } from '$lib/stores/reactions';
    import { blur } from '$lib/utils/platform';

    let { targetEventId, isOwn = false, onReact } = $props<{
        targetEventId: string;
        isOwn?: boolean;
        onReact?: (emoji: string) => void;
    }>();

    let container: HTMLElement | null = null;
    let isVisible = $state(false);
    let summaries = $state<ReactionSummary[]>([]);
    let unsubscribe: (() => void) | null = null;

    onMount(() => {
        if (typeof window === 'undefined') return;
        if (!container) {
            // Treat as visible fallback
            isVisible = true;
            return;
        }

        const manager = IntersectionObserverManager.getInstance();
        manager.observe(container, (entry) => {
            isVisible = entry.isIntersecting;
        });

        return () => {
            if (container) manager.unobserve(container);
            if (unsubscribe) {
                unsubscribe();
                unsubscribe = null;
            }
        };
    });

    $effect(() => {
        if (!targetEventId) return;

        if (!isVisible) {
            if (unsubscribe) {
                unsubscribe();
                unsubscribe = null;
            }
            return;
        }

        reactionsStore.refreshSummariesForTarget(targetEventId).then(() => {
            if (unsubscribe) {
                unsubscribe();
            }
            unsubscribe = reactionsStore.subscribeToMessageReactions(targetEventId, (value) => {
                summaries = value;
            });
        });
    });
</script>

<div bind:this={container} class={`relative z-10 ${isOwn ? 'flex justify-end pe-3' : 'flex justify-start ps-3'}`} style="margin-top: -10px;">
    {#if isVisible && summaries.length > 0}
        <div class="flex flex-wrap gap-1 text-xs">
            {#each summaries as summary}
                <button
                    type="button"
                    onclick={() => onReact?.(summary.emoji)}
                    class={`
                        inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded-full border text-[10px] shadow-sm transition-all
                        ${blur('md')}
                        border-gray-200/50 bg-white/90 text-gray-700 dark:border-slate-600/50 dark:bg-slate-800/90 dark:text-slate-200
                        ${summary.byCurrentUser
                            ? 'font-semibold ring-1 ring-offset-0 ' + (isOwn ? 'ring-blue-300 dark:ring-blue-600' : 'ring-gray-300 dark:ring-slate-500')
                            : ''}
                        hover:bg-gray-100 dark:hover:bg-slate-700 active:scale-95 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500
                    `}
                    aria-label={`${summary.emoji} ${summary.count}${summary.byCurrentUser ? ' (yours)' : ''}`}
                >
                    <span>{summary.emoji}</span>
                    {#if summary.count > 1}
                        <span class="opacity-75">{summary.count}</span>
                    {/if}
                </button>
            {/each}
        </div>
    {/if}
</div>
