import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import * as audioMeta from '../src/infra/localMusic/common/parseAudioMeta.ts';
import taglibWriter from '../src/infra/audioTag/main/backends/taglibWasm.ts';

const { parseAudioMeta } = audioMeta;

const temporaryRoot = fileURLToPath(new URL('../.cache/tests/', import.meta.url));
await mkdir(temporaryRoot, { recursive: true });
const directory = await mkdtemp(path.join(temporaryRoot, 'local-metadata-'));
after(() => rm(directory, { recursive: true, force: true }));

// 80 个单声道 PCM 样本：8000 Hz、16 bit、0.01 秒。
const wav = Buffer.alloc(44 + 160);
wav.write('RIFF', 0);
wav.writeUInt32LE(wav.length - 8, 4);
wav.write('WAVEfmt ', 8);
wav.writeUInt32LE(16, 16);
wav.writeUInt16LE(1, 20);
wav.writeUInt16LE(1, 22);
wav.writeUInt32LE(8000, 24);
wav.writeUInt32LE(16000, 28);
wav.writeUInt16LE(2, 32);
wav.writeUInt16LE(16, 34);
wav.write('data', 36);
wav.writeUInt32LE(160, 40);

test('真实 WAV 格式值、并发去重与缓存复用', async () => {
    const filePath = path.join(directory, 'tone.wav');
    await writeFile(filePath, wav);
    const [first, second] = await Promise.all([parseAudioMeta(filePath), parseAudioMeta(filePath)]);
    assert.deepEqual(first.format, {
        codec: 'PCM',
        container: 'WAVE',
        lossless: true,
        bitrate: 128000,
        sampleRate: 8000,
        bitsPerSample: 16,
        numberOfChannels: 1,
        duration: 0.01,
    });
    assert.equal(first, second);
    assert.equal(await parseAudioMeta(filePath, { skipCovers: true, skipLyrics: true }), first);
    assert.deepEqual(first.audio, {
        codec: 'WAV',
        lossless: true,
        bitrate: 128000,
        sampleRate: 8000,
        bitsPerSample: 16,
        channels: 1,
    });
});

test('解析失败不缓存，修复文件后相同指纹可重试', async () => {
    const filePath = path.join(directory, 'repaired.bin');
    const options = { fileInfo: { size: wav.length, mtime: 1 } };
    await writeFile(filePath, Buffer.alloc(wav.length));
    await assert.rejects(parseAudioMeta(filePath, options));
    await writeFile(filePath, wav);
    assert.equal((await parseAudioMeta(filePath, options)).format.sampleRate, 8000);
});

test('真实标签写入使已有解析缓存失效', async () => {
    const filePath = path.join(directory, 'tagged.mp3');
    // 两个 MPEG-1 Layer III 帧，128 kbit/s、44100 Hz；无需启动音频设备。
    const frame = Buffer.alloc(417);
    frame.set([0xff, 0xfb, 0x90, 0x64]);
    await writeFile(filePath, Buffer.concat([frame, frame]));
    const before = await parseAudioMeta(filePath);
    const { manager, handlers } = await loadLocalMusicManager({
        '../common/parseAudioMeta': audioMeta,
    });
    manager.audioTag = taglibWriter;
    const saved = [];
    manager.queries = { updateMusicMeta: { run: (tags) => saved.push(tags) } };
    manager.windowManager = { broadcast: () => {} };
    const tags = { title: 'Updated title', artist: 'Artist', album: 'Album' };
    const update = handlers.get('update');
    assert.equal(handlers.get('can-write')(null, filePath), true);
    assert.deepEqual(await update(null, filePath, tags), {
        fileTagWritten: true,
        tagWarning: null,
    });
    assert.deepEqual(saved, [{ filePath, ...tags }]);
    // 故意沿用写入前指纹，确认是 writer 显式失效，而非仅靠 stat 变化。
    const afterWrite = await parseAudioMeta(filePath, {
        fileInfo: { size: before.fileSize, mtime: before.fileMtime },
    });
    assert.notEqual(afterWrite, before);
    assert.equal(afterWrite.title, 'Updated title');

    manager.audioTag = {
        canWrite: taglibWriter.canWrite,
        write: async () => {
            throw new Error('文件写入失败');
        },
    };
    assert.deepEqual(await update(null, filePath, tags), {
        fileTagWritten: false,
        tagWarning: '文件写入失败',
    });
    assert.notEqual(
        await parseAudioMeta(filePath, {
            fileInfo: { size: before.fileSize, mtime: before.fileMtime },
        }),
        afterWrite,
        '尝试写入失败时同样丢弃缓存',
    );
    const unsupportedPath = path.join(directory, 'segment.m4s');
    assert.equal(handlers.get('can-write')(null, unsupportedPath), false);
    const unsupported = await update(null, unsupportedPath, tags);
    assert.equal(unsupported.fileTagWritten, false);
    assert.match(unsupported.tagWarning, /仅更新数据库记录/);
    assert.deepEqual(saved.slice(1), [
        { filePath, ...tags },
        { filePath: unsupportedPath, ...tags },
    ]);
});

async function loadMainModule(relativePath, dependencies = {}, schedule = setTimeout) {
    const require = createRequire(import.meta.url);
    const ts = require('typescript');
    const source = await readFile(new URL(relativePath, import.meta.url), 'utf8');
    const compiled = ts.transpileModule(source, {
        compilerOptions: {
            module: ts.ModuleKind.CommonJS,
            target: ts.ScriptTarget.ES2022,
            esModuleInterop: true,
        },
    }).outputText;
    const module = { exports: {} };
    new Function('require', 'module', 'exports', 'setTimeout', compiled)(
        (name) => (Object.hasOwn(dependencies, name) ? dependencies[name] : require(name)),
        module,
        module.exports,
        schedule,
    );
    return module.exports;
}

test('系统打开混合文件或目录时，坏文件不阻止好文件入队播放', async ({ mock }) => {
    const folder = path.join(directory, 'open-with');
    await mkdir(folder);
    const good = path.join(folder, 'good.wav');
    const bad = path.join(folder, 'bad.wav');
    await Promise.all([writeFile(good, wav), writeFile(bad, Buffer.alloc(0))]);

    const constants = { SUPPORTED_AUDIO_EXTS: new Set(['.wav']), LOCAL_PLUGIN_NAME: 'local' };
    const i18n = { t: (key) => key };
    const scanner = await loadMainModule('../src/infra/localMusic/main/scanner.ts', {
        '@common/constant': constants,
    });
    const itemFactory = await loadMainModule('../src/infra/localMusic/main/localMusicItem.ts', {
        '@common/constant': constants,
        '@infra/i18n/main': i18n,
    });
    const localMusic = await loadMainModule('../src/infra/localMusic/main/pathImport.ts', {
        '@common/constant': constants,
        '../common/parseAudioMeta': audioMeta,
        './scanner': scanner,
        './localMusicItem': itemFactory,
    });
    const events = [];
    const failures = mock.method(console, 'warn', () => {});
    const { playLocalFiles } = await loadMainModule(
        '../src/renderer/mainWindow/core/playLocalFiles.ts',
        {
            '@infra/i18n/renderer': i18n,
            '@infra/localMusic/renderer': { importPaths: localMusic.importPaths },
            '@renderer/mainWindow/components/ui/Toast': {
                showToast: (message) => events.push(message),
            },
            './trackPlayer': {
                addNext: (items) => events.push(items.map(({ localPath }) => localPath)),
                playMusic: async (item) => events.push(item.localPath),
            },
        },
    );
    for (const input of [[good, bad], [folder]]) {
        await playLocalFiles(input);
        assert.deepEqual(events.splice(0), [[good], 'local_music.import_partial', good]);
    }
    assert.deepEqual(
        failures.mock.calls.map(({ arguments: [, records] }) => records[0].filePath),
        [bad, bad],
    );
});

async function loadLocalMusicManager(overrides = {}) {
    // 隔离 Electron/数据库入口，执行实际主进程 IPC handler，不启动应用。
    const handlers = new Map();
    const dependencies = {
        electron: { ipcMain: { handle: (channel, handler) => handlers.set(channel, handler) } },
        nanoid: {},
        '@common/constant': {},
        '../common/constant': {
            IPC: {
                GET_METADATA: 'metadata',
                GET_AUDIO_INFO: 'audio-info',
                UPDATE_MUSIC_ITEM: 'update',
                CAN_WRITE_TAGS: 'can-write',
                SYNC_SCAN_FOLDERS: 'sync-folders',
                LIBRARY_CHANGED: 'library-changed',
                SCAN_PROGRESS: 'scan-progress',
            },
            SCAN_BATCH_SIZE: 100,
        },
        './scanner': {},
        './metadataParser': {},
        './pathImport': {},
        '../common/parseAudioMeta': {},
        ...overrides,
    };
    const { default: manager } = await loadMainModule(
        '../src/infra/localMusic/main/index.ts',
        dependencies,
        () => {},
    );
    manager.registerIpcHandlers();
    return { manager, handlers };
}

test('详情只补齐同一文件的已知格式，不覆盖扫描得到的时长', async () => {
    const meta = {
        fileSize: 100,
        fileMtime: 12.5,
        format: { duration: undefined, sampleRate: 96000, lossless: false, bitrate: 0 },
        common: {},
        native: {},
    };
    const { manager, handlers } = await loadLocalMusicManager({
        '../common/parseAudioMeta': {
            parseAudioMeta: async (_filePath, options) => {
                assert.equal(options.includeDetails, true);
                assert.notEqual(options.duration, true);
                return meta;
            },
        },
    });
    let saved;
    manager.queries = {
        getFileMetadata: {
            get: () => ({
                title: 'Library title',
                artist: '',
                album: '',
                formatSize: 100,
                formatMtime: 12.5,
                audioFormat: JSON.stringify({
                    duration: 123.5,
                    sampleRate: 48000,
                    lossless: true,
                    bitrate: 128000,
                }),
            }),
        },
        updateRawAudioFormat: {
            run: (value) => {
                saved = JSON.parse(value.audioFormat);
            },
        },
    };
    const getMetadata = handlers.get('metadata');
    const result = await getMetadata(null, path.join(directory, 'vbr.mp3'));
    assert.deepEqual(result.format, {
        duration: 123.5,
        sampleRate: 96000,
        lossless: false,
        bitrate: 0,
    });
    assert.deepEqual(saved, result.format);
    assert.equal(meta.format.duration, undefined, '不修改共享解析缓存');
    for (const fingerprint of [
        { fileSize: 101, fileMtime: 12.5 },
        { fileSize: 100, fileMtime: 13 },
    ]) {
        Object.assign(meta, fingerprint);
        assert.equal(
            (await getMetadata(null, path.join(directory, 'vbr.mp3'))).format.duration,
            undefined,
        );
        assert.equal(Object.hasOwn(saved, 'duration'), false);
    }
});

test('多目录扫描保留成功结果、失败后继续，最终只通知一次', async () => {
    const folders = ['A', 'B', 'C'].map((id) => ({ id, folderPath: path.join(directory, id) }));
    const discovered = [];
    const diffed = [];
    const written = [];
    const lastScanned = [];
    const broadcasts = [];
    const { manager, handlers } = await loadLocalMusicManager({
        './scanner': {
            discoverAudioFiles: async (folderPath) => {
                discovered.push(folderPath);
                if (folderPath === folders[1].folderPath) throw new Error('EACCES: 无法读取目录');
                return {
                    files: [{ filePath: path.join(folderPath, 'track.wav'), size: 100, mtime: 12 }],
                    unreadableDirs: [],
                    unreadableFiles: [],
                    failures: [],
                };
            },
            diffWithDb: (files) => ({
                added: files,
                changed: [],
                removed: [],
                unchanged: 0,
                missingFormat: [],
            }),
        },
        './metadataParser': {
            parseFileMetadata: async (filePath, fileSize, fileMtime, scanFolderId) => ({
                filePath,
                fileSize,
                fileMtime,
                scanFolderId,
                platform: '本地',
                id: filePath,
                title: 'Track',
                artist: '',
                album: '',
                duration: 1,
                artwork: null,
                folder: path.dirname(filePath),
                createdAt: 1,
            }),
        },
    });
    manager.db = { getDatabase: () => ({ transaction: (operation) => operation }) };
    manager.appConfig = { getConfigByKey: () => [] };
    manager.windowManager = { broadcast: (channel) => broadcasts.push(channel) };
    manager.queries = {
        getAllScanFolders: { all: () => folders },
        getLocalMusicByScanFolder: {
            all: (id) => {
                diffed.push(id);
                return [];
            },
        },
        upsertLocalMusic: { run: (item) => written.push(item.scanFolderId) },
        updateScanFolderLastScan: { run: (item) => lastScanned.push(item.id) },
        deleteLocalMusic: { run: () => assert.fail('发现失败的目录不能删除库记录') },
    };
    const syncFolders = handlers.get('sync-folders');
    const result = await syncFolders(
        null,
        folders.map((folder) => folder.folderPath),
    );
    assert.deepEqual(
        discovered,
        folders.map((folder) => folder.folderPath),
    );
    assert.deepEqual(diffed, ['A', 'C']);
    assert.deepEqual(written, ['A', 'C']);
    assert.deepEqual(lastScanned, ['A', 'C']);
    assert.equal(result.added, 2);
    assert.equal(result.failed, 1);
    assert.deepEqual(result.failures, [
        { filePath: folders[1].folderPath, reason: 'EACCES: 无法读取目录' },
    ]);
    assert.equal(broadcasts.filter((channel) => channel === 'library-changed').length, 1);

    // 配置事务失败不能降级成扫描结果。
    manager.db = {
        getDatabase: () => ({
            transaction: () => {
                throw new Error('配置写入失败');
            },
        }),
    };
    await assert.rejects(
        syncFolders(
            null,
            folders.map((folder) => folder.folderPath),
        ),
        /配置写入失败/,
    );
    assert.equal(broadcasts.filter((channel) => channel === 'library-changed').length, 1);
});

const v5Schema = `
    CREATE TABLE scan_folders (
        id TEXT PRIMARY KEY, folder_path TEXT NOT NULL UNIQUE,
        last_scan_at INTEGER, created_at INTEGER NOT NULL
    );
    CREATE TABLE local_music (
        file_path TEXT PRIMARY KEY, platform TEXT NOT NULL, music_id TEXT NOT NULL,
        title TEXT NOT NULL, artist TEXT DEFAULT '', album TEXT DEFAULT '',
        duration REAL, artwork TEXT, folder TEXT NOT NULL, file_size INTEGER,
        file_mtime INTEGER, scan_folder_id TEXT NOT NULL, created_at INTEGER NOT NULL
    );
    CREATE INDEX idx_local_music_artist ON local_music(artist);
    CREATE INDEX idx_local_music_album ON local_music(album);
    CREATE INDEX idx_local_music_folder ON local_music(folder);
    CREATE INDEX idx_local_music_scan_folder ON local_music(scan_folder_id);
    CREATE INDEX idx_local_music_identity ON local_music(platform, music_id);
`;
const summaryColumns = {
    codec: 'TEXT',
    lossless: 'INTEGER',
    bitrate: 'INTEGER',
    sample_rate: 'INTEGER',
    bits_per_sample: 'INTEGER',
    channels: 'INTEGER',
};
const rawFormatColumns = {
    audio_format: 'TEXT',
    audio_format_size: 'INTEGER',
    audio_format_mtime: 'REAL',
};

for (const [variant, existingColumns] of [
    ['v5', {}],
    ['fork v6', rawFormatColumns],
    ['upstream v6', summaryColumns],
]) {
    test(`SQLite ${variant} → v7 只加缺列，保留原始数据和索引，重复执行无变化`, async (t) => {
        const db = new Database(':memory:');
        t.after(() => db.close());
        db.exec(v5Schema);
        db.pragma(`user_version = ${variant === 'v5' ? 5 : 6}`);
        for (const [column, type] of Object.entries(existingColumns)) {
            db.exec(`ALTER TABLE local_music ADD COLUMN ${column} ${type}`);
        }
        db.exec(`
            INSERT INTO scan_folders VALUES ('folder', '/music', 42, 12);
            INSERT INTO local_music (file_path, platform, music_id, title, artist, album,
                duration, folder, file_size, file_mtime, scan_folder_id, created_at)
            VALUES ('/music/edited.mp3', '本地', 'edited', '手改标题', '手改作者', '手改专辑',
                    123.5, '/music', 100, 178, 'folder', 17),
                   ('/music/unknown.mp3', '本地', 'unknown', '未知格式', '', '',
                    NULL, '/music', 66, 179, 'folder', 21);
        `);
        if (variant === 'fork v6') {
            db.prepare(
                `UPDATE local_music SET audio_format = ?, audio_format_size = 100,
                audio_format_mtime = 178.625 WHERE music_id = 'edited'`,
            ).run(
                JSON.stringify({ codec: 'MPEG 1 Layer 3', numberOfChannels: 2, duration: 123.5 }),
            );
        } else if (variant === 'upstream v6') {
            db.exec(`
                UPDATE local_music SET codec = 'MP3', lossless = 0, bitrate = 128000,
                    sample_rate = 44100, bits_per_sample = 16, channels = 2 WHERE music_id = 'edited';
                UPDATE local_music SET codec = '' WHERE music_id = 'unknown';
            `);
        }

        const tableInfo = () => db.pragma('table_info(local_music)');
        const rows = () => db.prepare('SELECT * FROM local_music ORDER BY music_id').all();
        const folders = () => db.prepare('SELECT * FROM scan_folders').all();
        const indexes = () =>
            db
                .prepare(
                    `SELECT name, sql FROM sqlite_schema
            WHERE type = 'index' AND tbl_name = 'local_music' ORDER BY name`,
                )
                .all();
        const originalColumns = tableInfo();
        const originalRows = rows();
        const originalFolders = folders();
        const originalIndexes = indexes();
        assert.equal(originalIndexes.filter(({ sql }) => sql).length, 5);

        const { default: database } = await loadMainModule('../src/infra/database/main.ts', {
            './common/constant': {},
        });
        database.db = db;
        const expected = { ...summaryColumns, ...rawFormatColumns };
        const newColumns = Object.entries(expected).filter(([name]) => !(name in existingColumns));
        for (let attempt = 0; attempt < 2; attempt++) {
            database.runMigrations();
            assert.equal(db.pragma('user_version', { simple: true }), 7);
            const columns = tableInfo();
            assert.deepEqual(columns.slice(0, originalColumns.length), originalColumns);
            assert.deepEqual(
                columns
                    .slice(originalColumns.length)
                    .map(({ name, type, notnull, dflt_value, pk }) => [
                        name,
                        type,
                        notnull,
                        dflt_value,
                        pk,
                    ]),
                newColumns.map(([name, type]) => [name, type, 0, null, 0]),
            );
            const nullFields = Object.fromEntries(newColumns.map(([name]) => [name, null]));
            assert.deepEqual(
                rows(),
                originalRows.map((row) => ({ ...row, ...nullFields })),
            );
            assert.deepEqual(folders(), originalFolders);
            assert.deepEqual(indexes(), originalIndexes);
        }
    });
}

test('仅补编码会刷新列表且保留手改标签；读取外部改动的详情不更新扫描指纹', async (t) => {
    const folder = await mkdtemp(path.join(directory, 'library-'));
    const track = path.join(folder, 'track.wav');
    const unknown = path.join(folder, 'unknown.wav');
    await writeFile(track, wav);
    await writeFile(unknown, Buffer.alloc(44));
    const originalFormat = JSON.stringify({ codec: 'PCM', duration: 0.01 });

    const db = new Database(':memory:');
    t.after(() => db.close());
    const { default: database } = await loadMainModule('../src/infra/database/main.ts', {
        './common/constant': {},
    });
    database.db = db;
    database.runMigrations();
    db.prepare(`INSERT INTO scan_folders VALUES ('library', ?, NULL, 1)`).run(folder);
    const insert =
        db.prepare(`INSERT INTO local_music (file_path, platform, music_id, title, artist,
        album, folder, file_size, file_mtime, scan_folder_id, created_at, audio_format,
        audio_format_size, audio_format_mtime) VALUES (?, '本地', ?, '手改标题', '手改作者',
        '手改专辑', ?, ?, ?, 'library', 1, ?, ?, ?)`);
    for (const [id, filePath, format] of [
        ['track', track, originalFormat],
        ['unknown', unknown, null],
    ]) {
        const { size, mtimeMs } = await stat(filePath);
        insert.run(filePath, id, folder, size, Math.floor(mtimeMs), format, size, mtimeMs);
    }
    const constants = { LOCAL_PLUGIN_NAME: '本地', SUPPORTED_AUDIO_EXTS: new Set(['.wav']) };
    const scanner = await loadMainModule('../src/infra/localMusic/main/scanner.ts', {
        '@common/constant': constants,
    });
    const metadataParser = await loadMainModule('../src/infra/localMusic/main/metadataParser.ts', {
        '@common/constant': constants,
        '@infra/localMusic/common/parseAudioMeta': audioMeta,
    });
    const { manager, handlers } = await loadLocalMusicManager({
        '@common/constant': constants,
        './scanner': scanner,
        './metadataParser': metadataParser,
        '../common/parseAudioMeta': audioMeta,
    });
    const broadcasts = [];
    manager.setup({
        db: database,
        appConfig: { getConfigByKey: () => [] },
        windowManager: { broadcast: (channel) => broadcasts.push(channel) },
        mediaMeta: { getMetaByDownloadPath: () => undefined },
        audioTag: taglibWriter,
    });
    const row = (id) => db.prepare('SELECT * FROM local_music WHERE music_id = ?').get(id);
    const before = row('track');
    await manager.idleRescan();
    await manager.idleRescan();
    assert.deepEqual(row('track'), {
        ...before,
        codec: 'WAV',
        lossless: 1,
        bitrate: 128000,
        sample_rate: 8000,
        bits_per_sample: 16,
        channels: 1,
    });
    assert.equal(row('unknown').codec, '');
    assert.equal(broadcasts.filter((channel) => channel === 'library-changed').length, 1);

    const longer = Buffer.concat([wav, Buffer.alloc(160)]);
    longer.writeUInt32LE(longer.length - 8, 4);
    longer.writeUInt32LE(320, 40);
    await writeFile(track, longer);
    await utimes(track, 42.125, 42.125);
    const result = await handlers.get('metadata')(null, track);
    assert.equal(result.fileSize, longer.length);
    assert.deepEqual(result.libraryTags, {
        title: '手改标题',
        artist: '手改作者',
        album: '手改专辑',
    });
    assert.equal(row('track').file_size, before.file_size);
    assert.equal(row('track').file_mtime, before.file_mtime);
    assert.equal(row('track').audio_format_mtime, result.fileMtime);
    assert.equal((await manager.scanFolder('library', folder)).updated, 1);
    const scanned = db.prepare('SELECT * FROM local_music WHERE file_path = ?').get(track);
    assert.equal(scanned.file_size, longer.length);
    assert.equal(scanned.file_mtime, Math.floor(result.fileMtime));
});
