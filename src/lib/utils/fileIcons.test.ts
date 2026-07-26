import { describe, it, expect } from 'vitest';
import {
    getFileIconInfo,
    getFileExtension,
    formatFileSize,
    detectMediaType,
    validateFileSize,
    MAX_FILE_SIZE
} from './fileIcons';

describe('fileIcons utilities', () => {
    describe('detectMediaType', () => {
        it('should detect image by MIME type', () => {
            const file = new File([''], 'test.png', { type: 'image/png' });
            expect(detectMediaType(file)).toBe('image');
        });

        it('should detect video by MIME type', () => {
            const file = new File([''], 'video.mp4', { type: 'video/mp4' });
            expect(detectMediaType(file)).toBe('video');
        });

        it('should detect audio by MIME type', () => {
            const file = new File([''], 'audio.mp3', { type: 'audio/mp3' });
            expect(detectMediaType(file)).toBe('audio');
        });

        it('should fallback to extension if MIME is generic or missing', () => {
            const file = new File([''], 'image.jpg', { type: 'application/octet-stream' });
            expect(detectMediaType(file)).toBe('image');

            const file2 = new File([''], 'video.mkv', { type: '' });
            expect(detectMediaType(file2)).toBe('video');
        });

        it('should handle uppercase extensions', () => {
            const file = new File([''], 'IMAGE.JPG', { type: '' });
            expect(detectMediaType(file)).toBe('image');
        });

        it('should return "file" for unknown extensions and generic MIME', () => {
            const file = new File([''], 'document.pdf', { type: 'application/pdf' });
            expect(detectMediaType(file)).toBe('file');
        });

        it('should handle files without extensions', () => {
            const file = new File([''], 'unknown', { type: '' });
            expect(detectMediaType(file)).toBe('file');
        });
    });

    describe('formatFileSize', () => {
        it('should format 0 bytes', () => {
            expect(formatFileSize(0)).toBe('0 B');
        });

        it('should format bytes', () => {
            expect(formatFileSize(500)).toBe('500 B');
        });

        it('should format kilobytes', () => {
            expect(formatFileSize(1024)).toBe('1.0 KB');
            expect(formatFileSize(1536)).toBe('1.5 KB');
        });

        it('should format megabytes', () => {
            expect(formatFileSize(1024 * 1024)).toBe('1.0 MB');
            expect(formatFileSize(1.5 * 1024 * 1024)).toBe('1.5 MB');
        });

        it('should format gigabytes', () => {
            expect(formatFileSize(1024 * 1024 * 1024)).toBe('1.0 GB');
        });
    });

    describe('validateFileSize', () => {
        it('should return true for files under or equal to MAX_FILE_SIZE', () => {
            const file = new File([''], 'test.txt');
            Object.defineProperty(file, 'size', { value: MAX_FILE_SIZE });
            expect(validateFileSize(file)).toBe(true);

            const fileSmall = new File([''], 'test.txt');
            Object.defineProperty(fileSmall, 'size', { value: 1024 });
            expect(validateFileSize(fileSmall)).toBe(true);
        });

        it('should return false for files over MAX_FILE_SIZE', () => {
            const file = new File([''], 'test.txt');
            Object.defineProperty(file, 'size', { value: MAX_FILE_SIZE + 1 });
            expect(validateFileSize(file)).toBe(false);
        });
    });

    describe('getFileExtension', () => {
        it('should return correct extension for known MIME types', () => {
            expect(getFileExtension('application/pdf')).toBe('.pdf');
            expect(getFileExtension('application/json')).toBe('.json');
        });

        it('should return empty string for unknown MIME types', () => {
            expect(getFileExtension('unknown/mime')).toBe('');
            expect(getFileExtension('image/jpeg')).toBe(''); // based on current mimeToExt map in code
        });

        it('should be case-insensitive', () => {
            expect(getFileExtension('APPLICATION/PDF')).toBe('.pdf');
        });
    });

    describe('getFileIconInfo', () => {
        it('should return correct icon info for PDF', () => {
            const info = getFileIconInfo('application/pdf');
            expect(info.label).toBe('PDF');
            expect(info.color).toContain('red');
            expect(info.svg).toContain('<svg');
        });

        it('should return correct icon info for archives', () => {
            const info = getFileIconInfo('application/zip');
            expect(info.label).toBe('ZIP');
            expect(info.color).toContain('yellow');
        });

        it('should return correct icon info for code files', () => {
            const info = getFileIconInfo('text/javascript');
            expect(info.label).toBe('CODE');
            expect(info.color).toContain('purple');
        });

        it('should return generic info for unknown MIME types', () => {
            const info = getFileIconInfo('application/unknown');
            expect(info.label).toBe('FILE');
            expect(info.color).toContain('gray');
        });
    });
});
