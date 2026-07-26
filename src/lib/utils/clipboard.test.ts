import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { copyTextToClipboard } from './clipboard';

describe('copyTextToClipboard', () => {
    let originalNavigator: any;
    let originalDocument: any;

    beforeEach(() => {
        // Save original globals
        originalNavigator = global.navigator;
        originalDocument = global.document;

        // Reset globals
        Object.defineProperty(global, 'navigator', {
            value: {},
            writable: true,
            configurable: true
        });

        Object.defineProperty(global, 'document', {
            value: {
                createElement: vi.fn(),
                body: {
                    appendChild: vi.fn(),
                    removeChild: vi.fn()
                },
                execCommand: vi.fn()
            },
            writable: true,
            configurable: true
        });
    });

    afterEach(() => {
        // Restore globals
        Object.defineProperty(global, 'navigator', {
            value: originalNavigator,
            writable: true,
            configurable: true
        });
        Object.defineProperty(global, 'document', {
            value: originalDocument,
            writable: true,
            configurable: true
        });
        vi.restoreAllMocks();
    });

    function setClipboard(value: any) {
        Object.defineProperty(global.navigator, 'clipboard', {
            value,
            writable: true,
            configurable: true
        });
    }

    describe('with navigator.clipboard', () => {
        it('uses navigator.clipboard.writeText if available', async () => {
            const writeTextMock = vi.fn().mockResolvedValue(undefined);
            setClipboard({ writeText: writeTextMock });

            const result = await copyTextToClipboard('test text');

            expect(writeTextMock).toHaveBeenCalledWith('test text');
            expect(result).toBe(true);
        });

        it('falls back to document.execCommand if writeText rejects', async () => {
            setClipboard({
                writeText: vi.fn().mockRejectedValue(new Error('Permission denied'))
            });

            const textareaMock = {
                value: '',
                style: {},
                focus: vi.fn(),
                select: vi.fn()
            };
            (global.document.createElement as any).mockReturnValue(textareaMock);
            (global.document.execCommand as any).mockReturnValue(true);

            const result = await copyTextToClipboard('test text');

            expect(global.document.createElement).toHaveBeenCalledWith('textarea');
            expect(textareaMock.value).toBe('test text');
            expect(global.document.execCommand).toHaveBeenCalledWith('copy');
            expect(result).toBe(true);
        });
    });

    describe('with document fallback', () => {
        it('uses document.execCommand if navigator.clipboard is undefined', async () => {
            setClipboard(undefined);

            const textareaMock = {
                value: '',
                style: {},
                focus: vi.fn(),
                select: vi.fn()
            };
            (global.document.createElement as any).mockReturnValue(textareaMock);
            (global.document.execCommand as any).mockReturnValue(true);

            const result = await copyTextToClipboard('test text');

            expect(global.document.createElement).toHaveBeenCalledWith('textarea');
            expect(global.document.execCommand).toHaveBeenCalledWith('copy');
            expect(result).toBe(true);
        });

        it('uses document.execCommand if navigator.clipboard.writeText is not a function', async () => {
            setClipboard({
                writeText: 'not a function'
            });

            const textareaMock = {
                value: '',
                style: {},
                focus: vi.fn(),
                select: vi.fn()
            };
            (global.document.createElement as any).mockReturnValue(textareaMock);
            (global.document.execCommand as any).mockReturnValue(true);

            const result = await copyTextToClipboard('test text');

            expect(global.document.createElement).toHaveBeenCalledWith('textarea');
            expect(global.document.execCommand).toHaveBeenCalledWith('copy');
            expect(result).toBe(true);
        });

        it('returns false if document.execCommand throws', async () => {
            setClipboard(undefined);

            const textareaMock = {
                value: '',
                style: {},
                focus: vi.fn(),
                select: vi.fn()
            };
            (global.document.createElement as any).mockReturnValue(textareaMock);
            (global.document.execCommand as any).mockImplementation(() => {
                throw new Error('execCommand failed');
            });

            const result = await copyTextToClipboard('test text');

            expect(global.document.createElement).toHaveBeenCalledWith('textarea');
            expect(global.document.execCommand).toHaveBeenCalledWith('copy');
            expect(result).toBe(false);
        });

        it('returns false if document.createElement throws', async () => {
            setClipboard(undefined);

            (global.document.createElement as any).mockImplementation(() => {
                throw new Error('createElement failed');
            });

            const result = await copyTextToClipboard('test text');

            expect(global.document.createElement).toHaveBeenCalledWith('textarea');
            expect(result).toBe(false);
        });

        it('returns false if execCommand returns false', async () => {
            setClipboard(undefined);

            const textareaMock = {
                value: '',
                style: {},
                focus: vi.fn(),
                select: vi.fn()
            };
            (global.document.createElement as any).mockReturnValue(textareaMock);
            (global.document.execCommand as any).mockReturnValue(false);

            const result = await copyTextToClipboard('test text');

            expect(global.document.createElement).toHaveBeenCalledWith('textarea');
            expect(global.document.execCommand).toHaveBeenCalledWith('copy');
            expect(result).toBe(false);
        });
    });

    describe('SSR environment', () => {
        it('returns false when navigator and document are undefined', async () => {
            // Delete globals to simulate SSR completely
            Object.defineProperty(global, 'navigator', {
                value: undefined,
                writable: true,
                configurable: true
            });
            Object.defineProperty(global, 'document', {
                value: undefined,
                writable: true,
                configurable: true
            });

            const result = await copyTextToClipboard('test text');

            expect(result).toBe(false);
        });
    });
});
