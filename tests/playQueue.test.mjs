// Pure logic only: transpile project TypeScript in memory; no Electron, network or audio.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import vm from 'node:vm';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import ts from 'typescript';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const queuePath = 'src/renderer/mainWindow/core/trackPlayer/playQueue.ts';
const playerPath = 'src/renderer/mainWindow/core/trackPlayer/index.ts';
const music = (id) => ({ platform: 'test', id, title: id, artist: 'Artist' });
const [a, b, c, d] = ['a', 'b', 'c', 'd'].map(music);
const ids = (queue) => Array.from(queue.queue, (item) => item.id);

function deferred() {
    let resolve;
    let reject;
    const promise = new Promise((onResolve, onReject) => {
        resolve = onResolve;
        reject = onReject;
    });
    return { promise, resolve, reject };
}

function harness(random = () => 0) {
    const storage = new Map();
    const values = new Map();
    const subscribers = new Map();
    const atoms = Object.fromEntries(
        [
            'musicQueueAtom',
            'currentMusicAtom',
            'playerStateAtom',
            'repeatModeAtom',
            'progressAtom',
            'volumeAtom',
            'speedAtom',
            'qualityAtom',
            'sourceInfoAtom',
            'currentLyricAtom',
        ].map((name) => [name, name]),
    );
    const store = {
        get: (key) => values.get(key),
        set(key, value) {
            values.set(key, value);
            subscribers.get(key)?.();
        },
        sub: (key, callback) => subscribers.set(key, callback),
    };
    const syncKV = {
        get: (key) => JSON.parse(storage.get(key) ?? 'null'),
        set: (key, value) => storage.set(key, JSON.stringify(value)),
        remove: (key) => storage.delete(key),
    };
    const env = {
        db: [],
        writes: [],
        fromPlaylistIds: [],
        storage,
        syncKV,
        store,
        atoms,
        config: new Map(),
        errors: [],
        requestedQualities: [],
        requestedItems: [],
        syncedState: [],
        audioInfoPaths: [],
        decodedUrls: [],
        mediaSource: { url: 'https://example.test/audio' },
        audioFormat: { codec: 'FLAC', sampleRate: 44100, bitsPerSample: 16 },
    };
    const bridge = {
        getAll: async () => env.db,
        set: async (items, fromPlaylistId) => {
            env.writes.push(Array.from(items, (item) => item.id));
            env.fromPlaylistIds.push(fromPlaylistId);
        },
        add: async () => {},
        remove: async () => {},
        clear: async () => {},
    };
    const mocks = {
        './store': { store, ...atoms },
        '@renderer/common/kvStore': { syncKV },
        '@infra/playlist/renderer': {
            __esModule: true,
            default: {
                getRawMusicItem: async (...args) => env.getRawMusicItem?.(...args) ?? null,
                isFavoriteMusic: () => false,
                subscribeFavoriteChange() {},
            },
            playQueueBridge: bridge,
        },
        '@common/delay': async () => {
            env.delayStarted?.resolve();
            return env.delayPromise;
        },
        '@common/throttle': (callback) => callback,
        '@infra/pluginManager/renderer': {
            callPluginMethod: async () => {
                if (env.enrichmentError) throw env.enrichmentError;
                return env.musicInfoPromise ?? null;
            },
            getPluginByPlatform: () => ({ hash: 'mock' }),
            adapters: {
                getMediaSource: async ({ musicItem, quality }) => {
                    env.requestedQualities.push(quality);
                    env.requestedItems.push(musicItem);
                    return env.mediaSource
                        ? { ...env.mediaSource, quality: env.mediaSource.quality ?? quality }
                        : null;
                },
            },
        },
        '@infra/appConfig/renderer': {
            getConfigByKey: (key) => env.config.get(key),
            onConfigUpdated: (callback) => (env.onConfigUpdated = callback),
        },
        '@infra/downloadManager/renderer': {
            isDownloaded: () => env.download,
            removeDownload: async () => {},
        },
        '@infra/fsUtil/renderer': {
            isFile: async () => true,
            addFileScheme: (filePath) => pathToFileURL(filePath).href,
            fileUrlToPath: (url) => {
                env.decodedUrls.push(url);
                return env.decodedPath ?? fileURLToPath(url);
            },
        },
        '@infra/localMusic/renderer': {
            getAudioInfo: async (filePath) => {
                env.audioInfoPaths.push(filePath);
                if (env.metadataError) throw env.metadataError;
                return env.audioFormat;
            },
        },
        '@infra/appSync/renderer/main': {
            syncAppState: (patch) => env.syncedState.push(patch),
            onSubscribe() {},
            onCommand() {},
        },
        '../recentlyPlayed': { addToRecentlyPlayed: async () => {} },
        './audioController': { createAudioController: () => env.audio },
        './lyricManager': class {
            async fetchLyric() {}
            reset() {}
        },
    };
    const modules = new Map();
    function load(relativePath) {
        const filename = path.resolve(root, relativePath);
        if (modules.has(filename)) return modules.get(filename);
        const source = readFileSync(filename, 'utf8');
        const { outputText, diagnostics } = ts.transpileModule(source, {
            compilerOptions: {
                module: ts.ModuleKind.CommonJS,
                target: ts.ScriptTarget.ES2021,
                esModuleInterop: true,
            },
            reportDiagnostics: true,
        });
        assert.equal(diagnostics.length, 0, filename);
        const exports = {};
        modules.set(filename, exports);
        vm.runInNewContext(
            outputText,
            {
                exports,
                require: (name) => {
                    if (Object.hasOwn(mocks, name)) return mocks[name];
                    if (name.startsWith('@common/')) return load(`src/common/${name.slice(8)}.ts`);
                    if (name.startsWith('.'))
                        return load(path.resolve(path.dirname(filename), `${name}.ts`));
                    throw new Error(`Unexpected dependency: ${name}`);
                },
                localStorage: {
                    getItem: (key) => storage.get(key) ?? null,
                    setItem: (key, value) => storage.set(key, value),
                    removeItem: (key) => storage.delete(key),
                },
                console: { ...console, error: (...args) => env.errors.push(args) },
                window: { addEventListener() {} },
                navigator: {
                    mediaSession: { setActionHandler() {} },
                    mediaDevices: { addEventListener() {} },
                },
            },
            { filename },
        );
        return exports;
    }
    env.Queue = load(queuePath).default;
    env.queue = new env.Queue(random);
    env.constants = load('src/common/constant.ts');
    env.player = ({ resolveSources = false } = {}) => {
        const player = load(playerPath).default;
        const audio = Object.assign(new EventEmitter(), {
            hasSource: true,
            seeks: [],
            position: 12,
            plays: 0,
            pauses: 0,
            sources: [],
            playerState: env.constants.PlayerState.Playing,
            isPlayRequested: true,
            seekTo(seconds) {
                this.seeks.push(seconds);
                this.position = seconds;
            },
            play() {
                this.plays++;
                this.isPlayRequested = true;
                this.playerState = env.constants.PlayerState.Playing;
            },
            pause() {
                this.pauses++;
                this.isPlayRequested = false;
                this.playerState = env.constants.PlayerState.Paused;
                this.emit('stateChange', this.playerState);
            },
            prepareTrack() {
                this.hasSource = false;
                this.playerState = env.constants.PlayerState.None;
            },
            setTrackSource(source) {
                this.sources.push(source);
                this.hasSource = true;
                this.playerState = env.constants.PlayerState.None;
            },
            setVolume() {},
            setSpeed() {},
            setSinkId: async () => {},
            updateMetadata(item) {
                this.metadata = item;
            },
            reset() {
                this.hasSource = false;
                this.playerState = env.constants.PlayerState.None;
            },
        });
        env.audio = audio;
        player.playQueue = env.queue;
        player.audioController = audio;
        player.playRequested = true;
        player.lyricManager = { async fetchLyric() {}, reset() {} };
        if (!resolveSources) {
            player.resolveSource = async () => ({
                source: { url: 'mock:audio', quality: 'standard' },
                sourceInfo: { isLocal: false },
            });
        }
        store.set(atoms.currentMusicAtom, env.queue.getCurrentMusic());
        store.set(atoms.repeatModeAtom, env.constants.RepeatMode.Random);
        store.set(atoms.qualityAtom, 'standard');
        store.set(atoms.sourceInfoAtom, { isLocal: false });
        store.set(atoms.playerStateAtom, env.constants.PlayerState.Playing);
        store.set(atoms.progressAtom, { currentTime: 12, duration: 120 });
        return { player, audio };
    };
    return env;
}

test('Shuffle: one permutation, displayed indexes are navigation indexes, DB order stays intact', () => {
    const env = harness(() => 0.25);
    const q = env.queue;
    q.setQueue([a, b, c, d], { playIndex: 1 });
    q.enterShuffle();
    const order = ids(q);
    assert.equal(order[0], 'b');
    assert.deepEqual(env.writes[0], ['a', 'b', 'c', 'd']);
    assert.equal(env.store.get(env.atoms.musicQueueAtom), q.queue);
    const visited = [q.getCurrentMusic().id];
    for (let i = 1; i < order.length; i++) {
        const index = q.getNextIndex();
        assert.equal(index, i);
        q.setCurrentIndex(index);
        visited.push(q.getCurrentMusic().id);
    }
    assert.deepEqual(visited, order);
    assert.equal(new Set(visited).size, 4);
    assert.equal(q.getNextIndex(), 0);
    q.setCurrentIndex(2);
    assert.equal(q.getCurrentMusic().id, order[2]);
    assert.equal(q.findIndex(music(order[2])), 2);
    q.exitShuffle();
    assert.deepEqual(ids(q), ['a', 'b', 'c', 'd']);
    assert.equal(q.queue[q.getCurrentIndex()].id, order[2]);
});

test('Shuffle: restore reconciles keys after DB reorder/deletion/addition; invalid versions regenerate', async () => {
    const env = harness();
    const q = env.queue;
    q.setQueue([a, b, c, d], { playIndex: 0 });
    q.enterShuffle();
    q.setCurrentIndex(q.findIndex(b));
    env.syncKV.set('player.currentMusic', b);
    const saved = JSON.parse(env.storage.get('player.shuffleOrder'));
    assert.equal(saved.version, 1);
    assert.equal(saved.keys[saved.cursor], 'test\0b');
    env.db = [d, b, a, music('new')];
    const restored = new env.Queue(() => 0);
    await restored.setup();
    restored.enterShuffle(true);
    const expected = saved.keys.filter((key) => key !== 'test\0c').map((key) => key.split('\0')[1]);
    assert.deepEqual(ids(restored), [...expected, 'new']);
    assert.equal(restored.queue[restored.getCurrentIndex()].id, 'b');
    assert.equal(
        restored.queue[restored.getNextIndex()].id,
        ids(restored)[(restored.getCurrentIndex() + 1) % 4],
    );
    env.storage.set(
        'player.shuffleOrder',
        JSON.stringify({ version: 99, keys: ['missing'], cursor: 0 }),
    );
    const invalid = new env.Queue(() => 0);
    await invalid.setup();
    invalid.enterShuffle(true);
    assert.equal(invalid.queue[0].id, 'b');
    assert.equal(new Set(ids(invalid)).size, env.db.length);
});

test('Shuffle: insertion, append and deletion retain displayed successor and current identity', () => {
    const { queue: q } = harness();
    q.setQueue([a, b, c, d], { playIndex: 0 });
    q.enterShuffle();
    assert.equal(q.addNext([d, d]), true);
    assert.equal(q.queue[q.getNextIndex()].id, 'd');
    q.setCurrentIndex(q.getNextIndex());
    const successor = q.queue[q.getNextIndex()];
    q.remove(d);
    assert.equal(q.getCurrentIndex(), -1);
    assert.equal(q.queue[q.getNextIndex()].id, successor.id);
    q.setCurrentIndex(q.getNextIndex());
    const current = q.getCurrentMusic().id;
    q.append([music('new'), a, music('new')]);
    assert.equal(new Set(ids(q)).size, q.queue.length);
    assert.equal(q.getCurrentMusic().id, current);
    q.clear();
    assert.deepEqual(ids(q), []);
    q.setQueue([d, c], { playIndex: 1 });
    assert.deepEqual(ids(q), ['c', 'd']);
});

test('Random: repeated draws are real history; back/forward does not draw; history is bounded', () => {
    let draws = 0;
    const { queue: q } = harness(() => {
        draws++;
        return 0;
    });
    q.setQueue([a, b, c], { playIndex: 0 });
    q.enterRandom();
    q.setCurrentIndex(q.getNextIndex());
    assert.equal(q.getCurrentMusic().id, 'a');
    q.setCurrentIndex(q.getPrevIndex());
    assert.equal(q.getPrevIndex(), -1);
    q.setCurrentIndex(q.getNextIndex());
    assert.equal(draws, 1);
    for (let i = 0; i < 205; i++) q.setCurrentIndex(q.getNextIndex());
    let steps = 0;
    while (q.getPrevIndex() >= 0) {
        q.setCurrentIndex(q.getPrevIndex());
        steps++;
    }
    assert.equal(steps, 199);
});

test('Random: priority insertion, new candidates, manual branching and removed history', () => {
    const { queue: q } = harness(() => 0.99);
    q.setQueue([a, b, c], { playIndex: 0 });
    q.enterRandom();
    q.setCurrentIndex(q.getNextIndex()); // a -> c
    q.setCurrentIndex(q.getPrevIndex()); // a
    assert.equal(q.addNext([d, b]), true);
    q.setCurrentIndex(q.getNextIndex());
    assert.equal(q.getCurrentMusic().id, 'd');
    q.setCurrentIndex(q.getNextIndex());
    assert.equal(q.getCurrentMusic().id, 'b');
    q.setCurrentIndex(q.getPrevIndex());
    assert.equal(q.getCurrentMusic().id, 'd');
    q.setCurrentIndex(q.findIndex(c)); // manual selection branches history
    q.remove([a, d]);
    assert.equal(q.getPrevIndex(), -1);
    q.append([music('new')]);
    q.setCurrentIndex(q.getNextIndex());
    assert.equal(q.getCurrentMusic().id, 'new');
    q.remove(music('new'));
    q.setCurrentIndex(q.getNextIndex());
    assert.ok(['b', 'c'].includes(q.getCurrentMusic().id));
    assert.equal(q.addNext([q.getCurrentMusic()]), true);
    assert.equal(q.getNextIndex(), q.getCurrentIndex());
    const excluded = q.getCurrentMusic();
    assert.notEqual(q.queue[q.getNextIndex(excluded)].id, excluded.id);
});

test('Random: restore seeds current track; mode changes, replacement and clear reset history', async () => {
    const env = harness();
    env.db = [a, b];
    env.syncKV.set('player.currentMusic', b);
    const q = env.queue;
    await q.setup();
    q.enterRandom();
    assert.equal(q.getCurrentMusic().id, 'b');
    assert.equal(q.getPrevIndex(), -1);
    q.setCurrentIndex(q.getNextIndex());
    q.enterShuffle();
    assert.equal(q.isRandomActive, false);
    q.enterRandom();
    assert.equal(q.isShuffleActive, false);
    assert.equal(q.getPrevIndex(), -1);
    q.setQueue([c, d], { playIndex: 1 });
    assert.equal(q.getCurrentMusic().id, 'd');
    assert.equal(q.getPrevIndex(), -1);
    q.clear();
    assert.equal(q.getNextIndex(), -1);
    assert.equal(q.getPrevIndex(), -1);
    q.setQueue([a], { playIndex: 0 });
    assert.equal(q.getNextIndex(a), -1);
});

test('TrackPlayer: Random next and natural end restart same song at zero and record navigation', async () => {
    const env = harness();
    env.queue.setQueue([a, b], { playIndex: 0 });
    env.queue.enterRandom();
    const { player, audio } = env.player();
    await player.skipToNext();
    await player.advanceAfterCompletion();
    assert.deepEqual(audio.seeks, [0, 0]);
    assert.equal(audio.plays, 2);
    await player.skipToPrev();
    await player.skipToPrev();
    assert.equal(env.queue.getPrevIndex(), -1);
    assert.equal(audio.plays, 4);
    await player.skipToPrev();
    assert.equal(audio.plays, 4);
});

test('TrackPlayer: Shuffle replacement targets the input song; removing current respects navigation', async () => {
    const env = harness();
    env.queue.setQueue([a, b, c], { playIndex: 0 });
    env.queue.enterShuffle();
    const { player } = env.player();
    await player.playMusicWithReplaceQueue([a, b, c, d, c], {
        startItem: c,
        fromPlaylistId: 'playlist-1',
    });
    assert.equal(env.queue.getCurrentMusic().id, 'c');
    assert.deepEqual(env.writes.at(-1), ['a', 'b', 'c', 'd']);
    assert.equal(env.fromPlaylistIds.at(-1), 'playlist-1');
    const successor = env.queue.queue[env.queue.getNextIndex()];
    await player.removeMusic(c);
    assert.equal(env.queue.getCurrentMusic().id, successor.id);
    await player.playMusicWithReplaceQueue([]);
    assert.equal(env.store.get(env.atoms.currentMusicAtom), null);
});

test('TrackPlayer: play next reports no effective item outside Random', () => {
    const env = harness();
    env.queue.setQueue([a, b, c], { playIndex: 0 });
    const { player } = env.player();
    assert.equal(player.addNext([]), false);
    assert.equal(player.addNext([a, a]), false);
    assert.deepEqual(ids(env.queue), ['a', 'b', 'c']);
    assert.equal(player.addNext([a, c, c]), true);
    assert.deepEqual(ids(env.queue), ['a', 'c', 'b']);
});

test('TrackPlayer: full supplied item can play before the queue write reaches the database', async () => {
    const env = harness();
    const { player, audio } = env.player({ resolveSources: true });
    const full = { ...c, url: 'https://example.test/c', pluginField: 'c-source' };
    const lookup = [];
    env.getRawMusicItem = (platform, id) => {
        lookup.push(`${platform}:${id}`);
        return null;
    };
    env.queue.setQueue([a, b], { playIndex: 0 });
    env.queue.enterShuffle();
    await player.playMusic(full);
    assert.equal(env.queue.getCurrentMusic().id, 'c');
    assert.equal(env.requestedItems[0], full);
    assert.deepEqual(lookup, ['test:c']);
    assert.equal(audio.sources.length, 1);

    const replacement = { ...d, url: 'https://example.test/d', pluginField: 'd-source' };
    await player.playMusicWithReplaceQueue([a, replacement], { startItem: replacement });
    assert.equal(env.requestedItems[1], replacement);
    assert.equal(env.queue.getCurrentMusic().id, 'd');
});

test('TrackPlayer: Random failures exclude the failed item and stop after three without retry loops', async () => {
    const env = harness();
    env.queue.setQueue([a, b, c], { playIndex: 0 });
    env.queue.enterRandom();
    const { player, audio } = env.player();
    const attempts = [];
    audio.hasSource = false;
    player.resolveSource = async (item) => {
        attempts.push(item.id);
        throw new Error('Controlled source failure');
    };
    await player.playIndex(0);
    assert.deepEqual(attempts, ['a', 'b', 'a']);
    assert.equal(audio.pauses, 1);
    assert.equal(env.store.get(env.atoms.playerStateAtom), env.constants.PlayerState.Paused);
    assert.equal(audio.plays, 0);
});

test('TrackPlayer: receiving a URL does not reset the consecutive media-error limit', async () => {
    const env = harness();
    env.queue.setQueue([a, b], { playIndex: 0 });
    env.queue.enterRandom();
    const { player, audio } = env.player();
    await player.handlePlayError(a);
    assert.equal(env.queue.getCurrentMusic().id, 'b');
    await player.handlePlayError(b);
    assert.equal(env.queue.getCurrentMusic().id, 'a');
    await player.handlePlayError(a);
    assert.equal(audio.plays, 2);
    assert.equal(audio.pauses, 1);

    player.bindAudioEvents();
    player.consecutiveErrors = 2;
    audio.emit('stateChange', env.constants.PlayerState.Playing);
    assert.equal(player.consecutiveErrors, 0);
});

test('TrackPlayer: repeated Random selection while loading rejects the older same-key source', async () => {
    const env = harness();
    env.queue.setQueue([a, b], { playIndex: 0 });
    env.queue.enterRandom();
    const { player, audio } = env.player();
    audio.hasSource = false;
    const pending = [];
    const committed = [];
    const started = [];
    const firstStarted = new Promise((resolve) => started.push(resolve));
    const secondStarted = new Promise((resolve) => started.push(resolve));
    player.resolveSource = () =>
        new Promise((resolve) => {
            pending.push(resolve);
            started.shift()();
        });
    audio.setTrackSource = (source) => {
        committed.push(source.url);
        audio.hasSource = true;
    };
    const first = player.playIndex(0);
    await firstStarted;
    const second = player.skipToNext();
    await secondStarted;
    assert.equal(pending.length, 2);
    pending[1]({
        source: { url: 'mock:new', quality: 'standard' },
        sourceInfo: { isLocal: false },
    });
    await second;
    pending[0]({
        source: { url: 'mock:old', quality: 'standard' },
        sourceInfo: { isLocal: false },
    });
    await first;
    assert.deepEqual(committed, ['mock:new']);
});

test('Quality: source parsing reports external files/cache metadata without mutating playback atoms', async () => {
    const env = harness();
    const { player } = env.player({ resolveSources: true });
    const previous = env.store.get(env.atoms.sourceInfoAtom);
    env.mediaSource = { url: 'FILE:///C:/Music/example%20song.flac' };
    env.decodedPath = 'C:\\Music\\example song.flac';
    let result = await player.resolveSource(a, 'super');
    assert.equal(result.sourceInfo.isLocal, true);
    assert.equal(result.sourceInfo.localPath, env.decodedPath);
    assert.equal(result.sourceInfo.audioFormat, env.audioFormat);
    assert.deepEqual(env.decodedUrls, [env.mediaSource.url]);
    assert.deepEqual(env.audioInfoPaths, [env.decodedPath]);
    assert.equal(env.store.get(env.atoms.sourceInfoAtom), previous);
    assert.equal(env.store.get(env.atoms.qualityAtom), 'standard');

    env.metadataError = new Error('Unreadable tags');
    result = await player.resolveSource(a, 'super');
    assert.equal(result.source.url, env.mediaSource.url);
    assert.match(result.sourceInfo.metadataError, /Unreadable tags/);
    assert.equal(result.sourceInfo.audioFormat, undefined);
    assert.ok(env.errors.some((args) => String(args[0]).includes('local audio format')));

    env.metadataError = null;
    env.decodedPath = undefined;
    env.download = { path: '/music/cache.flac', quality: 'high' };
    const requests = env.requestedQualities.length;
    result = await player.resolveSource(a, 'super');
    assert.equal(result.sourceInfo.localPath, '/music/cache.flac');
    assert.equal(result.sourceInfo.isLocal, true);
    assert.equal(env.requestedQualities.length, requests);
});

test('Quality: setup uses saved online preference, then validated configured default', async () => {
    for (const [saved, configured, expected] of [
        ['high', 'super', 'high'],
        [null, 'super', 'super'],
        ['invalid', 'high', 'high'],
        [null, 'invalid', 'standard'],
    ]) {
        const env = harness();
        env.config.set('playMusic.defaultQuality', configured);
        if (saved !== null) env.syncKV.set('player.currentQuality', saved);
        const { player } = env.player({ resolveSources: true });
        await player.setup();
        assert.equal(player.onlineQuality, expected);
        assert.equal(env.store.get(env.atoms.qualityAtom), expected);
        assert.equal(env.store.get(env.atoms.sourceInfoAtom), null);
    }
});

test('Quality: changing the configured default affects subsequent tracks, not current source', async () => {
    const env = harness();
    env.config.set('playMusic.defaultQuality', 'standard');
    env.db = [a, b];
    const { player, audio } = env.player({ resolveSources: true });
    await player.setup();
    await player.playMusic(a);
    assert.equal(env.requestedQualities.at(-1), 'standard');
    env.onConfigUpdated({ 'playMusic.defaultQuality': 'super' });
    assert.equal(env.store.get(env.atoms.qualityAtom), 'standard');
    assert.equal(audio.sources.length, 1);
    await player.playMusic(b);
    assert.equal(env.requestedQualities.at(-1), 'super');
    assert.equal(env.syncKV.get('player.currentQuality'), 'super');
});

test('AppSync: publish the upcoming lyric line and clear it with the current line', async () => {
    const env = harness();
    const { player } = env.player();
    await player.setup();
    assert.equal(env.syncedState.at(-1).nextLrc, null);
    const lines = [0, 1].map((index) => ({ index, lrc: `line ${index}` }));
    const parser = { getLyricItems: () => lines };
    const setLyric = (lyric) => env.store.set(env.atoms.currentLyricAtom, lyric);
    setLyric({ parser });
    assert.equal(env.syncedState.at(-1).nextLrc, lines[0]);
    setLyric({ parser, currentLrc: lines[0] });
    assert.equal(env.syncedState.at(-1).nextLrc, lines[1]);
    setLyric({ parser, currentLrc: lines[1] });
    assert.equal(env.syncedState.at(-1).nextLrc, null);
    setLyric(null);
    assert.equal(env.syncedState.at(-1).currentLrc, null);
    assert.equal(env.syncedState.at(-1).nextLrc, null);
});

test('Quality: restored local files cannot change online preference or reload via setQuality', async () => {
    const env = harness();
    env.db = [a];
    env.syncKV.set('player.currentMusic', a);
    env.syncKV.set('player.currentQuality', 'high');
    env.mediaSource = { url: 'file:///music/external.flac', quality: 'super' };
    env.metadataError = new Error('Unsupported file tags');
    const { player, audio } = env.player({ resolveSources: true });
    await player.setup();
    assert.equal(env.store.get(env.atoms.sourceInfoAtom).isLocal, true);
    assert.match(env.store.get(env.atoms.sourceInfoAtom).metadataError, /Unsupported file tags/);
    assert.equal(env.store.get(env.atoms.playerStateAtom), env.constants.PlayerState.Paused);
    assert.equal(audio.plays, 0);
    player.resume();
    assert.equal(audio.plays, 1);
    const sourceCount = audio.sources.length;
    assert.equal(await player.setQuality('super'), false);
    assert.equal(audio.sources.length, sourceCount);
    assert.equal(env.syncKV.get('player.currentQuality'), 'high');
    assert.equal(player.onlineQuality, 'high');
    await player.handlePlayError(a);
    assert.equal(env.syncKV.get('player.currentQuality'), 'high');

    env.mediaSource = { url: 'https://example.test/online', quality: 'low' };
    await player.playMusic(b);
    assert.equal(env.requestedQualities.at(-1), 'high');
    assert.equal(env.store.get(env.atoms.sourceInfoAtom).isLocal, false);
    assert.equal(env.store.get(env.atoms.qualityAtom), 'low');
    assert.equal(env.syncKV.get('player.currentQuality'), 'high');
    player.reset();
    assert.equal(env.store.get(env.atoms.sourceInfoAtom), null);
});

test('Metadata: restored local playback receives its cover without reloading, seeking or autoplay', async () => {
    const env = harness();
    env.db = [a];
    env.syncKV.set('player.currentMusic', a);
    env.syncKV.set('player.currentProgress', 37);
    env.mediaSource = { url: 'file:///music/restored.flac' };
    const info = deferred();
    env.musicInfoPromise = info.promise;
    const { player, audio } = env.player({ resolveSources: true });
    const enrich = player.enrichCurrentMusic.bind(player);
    let enrichment;
    player.enrichCurrentMusic = (...args) => {
        enrichment = enrich(...args);
        return enrichment;
    };
    await player.setup();
    assert.ok(enrichment);
    assert.equal(audio.sources.length, 1);
    assert.deepEqual(audio.seeks, [37]);
    assert.equal(audio.plays, 0);
    const progress = env.store.get(env.atoms.progressAtom);
    const sourceInfo = env.store.get(env.atoms.sourceInfoAtom);
    info.resolve({
        artwork: 'data:image/png;base64,cover',
        title: 'With cover',
        platform: 'wrong',
        id: 'wrong',
    });
    await enrichment;
    const current = env.store.get(env.atoms.currentMusicAtom);
    assert.equal(current.artwork, 'data:image/png;base64,cover');
    assert.equal(current.title, 'With cover');
    assert.equal(current.platform, a.platform);
    assert.equal(current.id, a.id);
    assert.equal(audio.metadata.artwork, current.artwork);
    assert.equal(audio.sources.length, 1);
    assert.deepEqual(audio.seeks, [37]);
    assert.equal(audio.plays, 0);
    assert.equal(env.store.get(env.atoms.progressAtom), progress);
    assert.equal(env.store.get(env.atoms.sourceInfoAtom), sourceInfo);
    assert.equal(env.store.get(env.atoms.playerStateAtom), env.constants.PlayerState.Paused);
    player.resume();
    assert.equal(audio.plays, 1);
    assert.equal(audio.sources.length, 1);
    assert.deepEqual(audio.seeks, [37]);
});

test('Quality: online replacement uses the latest seek/pause state and commits matching source info', async () => {
    const env = harness();
    env.queue.setQueue([a], { playIndex: 0 });
    const { player, audio } = env.player();
    const started = deferred();
    const pending = deferred();
    player.resolveSource = () => {
        started.resolve();
        return pending.promise;
    };
    const switching = player.setQuality('high');
    await started.promise;
    player.seekTo(42); // The DOM position may change before the next timeupdate event.
    player.pause();
    const sourceInfo = { isLocal: false };
    pending.resolve({ source: { url: 'mock:high', quality: 'high' }, sourceInfo });
    assert.equal(await switching, true);
    assert.deepEqual(audio.seeks, [42, 42]);
    assert.equal(audio.plays, 0);
    assert.equal(env.store.get(env.atoms.playerStateAtom), env.constants.PlayerState.Paused);
    assert.equal(env.store.get(env.atoms.sourceInfoAtom), sourceInfo);
    assert.equal(env.store.get(env.atoms.qualityAtom), 'high');
    assert.equal(env.syncKV.get('player.currentQuality'), 'high');
});

test('Quality: stale switch success/failure cannot overwrite a newer local source or its state', async () => {
    for (const fail of [false, true]) {
        const env = harness();
        env.queue.setQueue([a, b], { playIndex: 0 });
        env.syncKV.set('player.currentQuality', 'standard');
        const { player, audio } = env.player();
        const started = deferred();
        const pending = deferred();
        const sourceInfo = { isLocal: true, localPath: '/music/new.flac' };
        player.resolveSource = async (_item, quality) => {
            if (quality === 'high') {
                started.resolve();
                return pending.promise;
            }
            return { source: { url: 'file:///music/new.flac', quality }, sourceInfo };
        };
        const switching = player.setQuality('high');
        await started.promise;
        await player.playIndex(1);
        const state = env.store.get(env.atoms.playerStateAtom);
        if (fail) pending.reject(new Error('Stale failure'));
        else
            pending.resolve({
                source: { url: 'mock:old', quality: 'high' },
                sourceInfo: { isLocal: false },
            });
        assert.equal(await switching, null);
        assert.equal(audio.sources.length, 1);
        assert.equal(audio.sources[0].url, 'file:///music/new.flac');
        assert.equal(env.store.get(env.atoms.sourceInfoAtom), sourceInfo);
        assert.equal(env.store.get(env.atoms.playerStateAtom), state);
        assert.equal(env.syncKV.get('player.currentQuality'), 'standard');
    }
});

test('Quality: rapid switches commit and report only the newest quality choice', async () => {
    const env = harness();
    env.queue.setQueue([a], { playIndex: 0 });
    const { player, audio } = env.player();
    const highStarted = deferred();
    const high = deferred();
    player.resolveSource = async (_item, quality) => {
        if (quality === 'high') {
            highStarted.resolve();
            return high.promise;
        }
        return { source: { url: `mock:${quality}`, quality }, sourceInfo: { isLocal: false } };
    };
    const older = player.setQuality('high');
    await highStarted.promise;
    assert.equal(await player.setQuality('super'), true);
    high.resolve({ source: { url: 'mock:high', quality: 'high' }, sourceInfo: { isLocal: false } });
    assert.equal(await older, null);
    assert.deepEqual(
        audio.sources.map((source) => source.url),
        ['mock:super'],
    );
    assert.equal(env.store.get(env.atoms.qualityAtom), 'super');
    assert.equal(env.syncKV.get('player.currentQuality'), 'super');
});

test('Quality: failed online resolution rolls back; selecting the current tier cancels a pending switch', async () => {
    const env = harness();
    env.queue.setQueue([a], { playIndex: 0 });
    env.syncKV.set('player.currentQuality', 'standard');
    const { player, audio } = env.player();
    const sourceInfo = env.store.get(env.atoms.sourceInfoAtom);
    player.resolveSource = async () => {
        throw new Error('Controlled quality failure');
    };
    assert.equal(await player.setQuality('high'), false);
    assert.equal(audio.sources.length, 0);
    assert.equal(env.store.get(env.atoms.sourceInfoAtom), sourceInfo);
    assert.equal(env.store.get(env.atoms.qualityAtom), 'standard');
    assert.equal(env.store.get(env.atoms.playerStateAtom), env.constants.PlayerState.Playing);
    assert.equal(env.syncKV.get('player.currentQuality'), 'standard');

    const started = deferred();
    const pending = deferred();
    player.resolveSource = () => {
        started.resolve();
        return pending.promise;
    };
    const switching = player.setQuality('high');
    await started.promise;
    assert.equal(await player.setQuality('standard'), true);
    pending.resolve({
        source: { url: 'mock:cancelled', quality: 'high' },
        sourceInfo: { isLocal: false },
    });
    assert.equal(await switching, null);
    assert.equal(audio.sources.length, 0);
    assert.equal(env.syncKV.get('player.currentQuality'), 'standard');
});

test('Intent: resume reuses an unresolved request and applies the last queued seek', async () => {
    const env = harness();
    env.queue.setQueue([a], { playIndex: 0 });
    const { player, audio } = env.player();
    const started = deferred();
    const pending = deferred();
    let resolutions = 0;
    audio.hasSource = false;
    player.resolveSource = () => {
        ++resolutions;
        started.resolve();
        return pending.promise;
    };
    const loading = player.playIndex(0);
    await started.promise;
    player.pause();
    player.seekTo(15);
    player.seekTo(28);
    player.resume();
    player.resume();
    pending.resolve({
        source: { url: 'mock:late', quality: 'standard' },
        sourceInfo: { isLocal: false },
    });
    await loading;
    assert.equal(resolutions, 1);
    assert.equal(audio.sources.length, 1);
    assert.equal(audio.plays, 1);
    assert.deepEqual(audio.seeks, [28]);
});

test('Intent: pause survives late initial/continuation sources; explicit resume can play them', async () => {
    for (const continuation of [false, true]) {
        const env = harness();
        env.queue.setQueue([a, b], { playIndex: 0 });
        const { player, audio } = env.player();
        player.bindAudioEvents();
        if (!continuation) audio.hasSource = false;
        const started = deferred();
        const pending = deferred();
        player.resolveSource = () => {
            started.resolve();
            return pending.promise;
        };
        const loading = continuation ? player.resumeFromTruncation(23) : player.playIndex(0);
        await started.promise;
        player.pause();
        assert.equal(env.store.get(env.atoms.playerStateAtom), env.constants.PlayerState.Paused);
        pending.resolve({
            source: { url: 'mock:late', quality: 'standard' },
            sourceInfo: { isLocal: false },
        });
        await loading;
        assert.equal(audio.sources.length, 1);
        assert.equal(audio.plays, 0);
        assert.equal(env.store.get(env.atoms.playerStateAtom), env.constants.PlayerState.Paused);
        if (continuation) assert.deepEqual(audio.seeks, [23]);
        await player.advanceAfterCompletion();
        assert.equal(env.queue.getCurrentMusic().id, 'a');
        player.resume();
        assert.equal(audio.plays, 1);
        assert.equal(audio.sources.length, 1);
    }
});

test('Intent: pause cancels delayed error skip; a new explicit next still plays', async () => {
    const env = harness();
    env.queue.setQueue([a, b], { playIndex: 0 });
    const { player, audio } = env.player();
    player.bindAudioEvents();
    env.delayStarted = deferred();
    const delay = deferred();
    env.delayPromise = delay.promise;
    const handling = player.handlePlayError(a);
    await env.delayStarted.promise;
    player.pause();
    delay.resolve();
    await handling;
    assert.equal(env.queue.getCurrentMusic().id, 'a');
    assert.equal(audio.plays, 0);
    assert.equal(audio.sources.length, 0);
    assert.equal(env.store.get(env.atoms.playerStateAtom), env.constants.PlayerState.Paused);
    await player.skipToNext();
    assert.equal(env.queue.getCurrentMusic().id, 'b');
    assert.equal(audio.plays, 1);
});

test('AudioController: queue fetch seek/play, abort released source, preserve metadata, retry failures', async () => {
    const requests = [];
    const audios = [];
    const hlsSources = [];
    class AudioMock {
        constructor() {
            audios.push(this);
            this._src = '';
            this.paused = true;
            this.error = null;
            this.plays = 0;
            this.currentTime = 0;
            this.readyState = 0;
            this.duration = 100;
        }
        get src() {
            return this._src;
        }
        set src(value) {
            this._src = value;
        }
        removeAttribute() {
            this._src = '';
        }
        load() {
            this.error = null;
            this.readyState = 0;
            this.currentTime = 0;
        }
        pause() {
            this.paused = true;
        } // Deliberately no native pause event.
        play() {
            this.plays++;
            this.paused = false;
            return Promise.resolve();
        }
    }
    class URLMock extends URL {
        static createObjectURL(blob) {
            return `blob:${blob.id}`;
        }
        static revokeObjectURL() {}
    }
    class HlsMock extends EventEmitter {
        static Events = { ERROR: 'hls-error' };
        static isSupported = () => true;
        config = {};
        attachMedia(audio) {
            this.audio = audio;
        }
        loadSource(url) {
            this.url = url;
            hlsSources.push(this);
        }
        destroy() {
            this.destroyed = true;
        }
    }
    const { constants } = harness();
    const session = { playbackState: 'none', metadata: null };
    const source = readFileSync(
        path.join(root, 'src/renderer/mainWindow/core/trackPlayer/audioController.ts'),
        'utf8',
    );
    const { outputText } = ts.transpileModule(source, {
        compilerOptions: {
            module: ts.ModuleKind.CommonJS,
            target: ts.ScriptTarget.ES2021,
            esModuleInterop: true,
        },
    });
    const exports = {};
    vm.runInNewContext(outputText, {
        exports,
        require: (name) => {
            if (name === 'eventemitter3') return EventEmitter;
            if (name === 'hls.js') return HlsMock;
            if (name === '@common/constant') return constants;
            if (name === '@infra/requestForwarder/renderer') return { buildProxyUrl: (url) => url };
            throw new Error(`Unexpected audio dependency: ${name}`);
        },
        Audio: AudioMock,
        URL: URLMock,
        AbortController,
        HTMLMediaElement: { HAVE_METADATA: 1 },
        MediaMetadata: class {
            constructor(data) {
                if (data.artwork) new URL(data.artwork[0].src);
                Object.assign(this, data);
            }
        },
        navigator: { mediaSession: session },
        location: { href: 'app://player' },
        fetch(url, { signal }) {
            const request = deferred();
            requests.push({ ...request, url, signal });
            return request.promise;
        },
    });
    const controller = exports.createAudioController();
    const audio = audios[0];
    const states = [],
        errors = [];
    controller.on('stateChange', (state) => states.push(state));
    controller.on('error', (...args) => errors.push(args));
    controller.updateMetadata({ ...a, artwork: 'https://[' });
    assert.equal(session.metadata.title, a.title);
    assert.equal(session.metadata.artwork, undefined);
    controller.updateMetadata({ ...a, artwork: 'https://example.test/art.png' });
    assert.equal(session.metadata.artwork[0].src, 'https://example.test/art.png');
    const fetchTrack = (id) =>
        controller.setTrackSource(
            { url: `https://example.test/${id}`, headers: { 'X-Test': 'mock' } },
            a,
        );
    const completeFetch = async (index, id) => {
        requests[index].resolve({ ok: true, blob: async () => ({ id }) });
        await new Promise(setImmediate);
    };
    fetchTrack('first');
    controller.play();
    assert.equal(controller.hasSource, true);
    assert.equal(controller.isPlayRequested, true);
    controller.seekTo(17);
    controller.seekTo(34);
    assert.equal(controller.position, 34);
    controller.pause();
    controller.pause();
    assert.deepEqual(states, [constants.PlayerState.Paused, constants.PlayerState.Paused]);
    assert.equal(session.playbackState, 'paused');
    assert.equal(controller.isPlayRequested, false);
    await completeFetch(0, 'first');
    assert.equal(audio.src, 'blob:first');
    audio.readyState = 1;
    audio.onloadedmetadata();
    audio.oncanplay();
    assert.equal(audio.plays, 0);
    assert.equal(audio.currentTime, 34);
    assert.equal(controller.hasSource, true);
    audio.error = { code: 3, message: 'Controlled decoding error' };
    audio.onerror({ type: 'error' });
    assert.equal(errors.length, 1);
    assert.equal(controller.hasSource, false);
    assert.equal(session.metadata.title, a.title);
    controller.play();
    assert.equal(audio.plays, 0);

    fetchTrack('released');
    controller.play();
    fetchTrack('retry');
    assert.equal(requests[1].signal.aborted, true);
    controller.play();
    await completeFetch(1, 'released');
    assert.equal(audio.src, '');
    assert.equal(audio.plays, 0);
    await completeFetch(2, 'retry');
    assert.equal(audio.src, 'blob:retry');
    assert.equal(audio.plays, 1);
    assert.notEqual(controller.playerState, constants.PlayerState.Playing);
    audio.onplaying();
    assert.equal(controller.playerState, constants.PlayerState.Playing);

    fetchTrack('http-error');
    requests[3].resolve({ ok: false, status: 403, blob: () => assert.fail('unexpected blob') });
    await new Promise(setImmediate);
    assert.equal(controller.hasSource, false);
    assert.match(errors.at(-1)[1].message, /HTTP 403/);

    controller.setTrackSource({ url: 'https://example.test/old.m3u8' }, a);
    assert.equal(controller.hasSource, true);
    controller.play();
    controller.seekTo(68);
    controller.setTrackSource({ url: 'https://example.test/new.m3u8' }, a);
    assert.equal(hlsSources[0].destroyed, true);
    hlsSources[0].emit('hls-error', 'hls-error', { fatal: true });
    assert.equal(errors.length, 2);
    assert.equal(controller.position, 0);
    controller.play();
    controller.seekTo(23);
    assert.equal(controller.isPlayRequested, true);
    audio.src = 'blob:hls';
    audio.readyState = 1;
    audio.onloadedmetadata();
    audio.oncanplay();
    assert.equal(audio.currentTime, 23);
    assert.equal(audio.plays, 2);
    hlsSources[1].emit('hls-error', 'hls-error', { fatal: true });
    audio.error = { code: 3 };
    audio.onerror({ type: 'error' });
    assert.equal(errors.length, 3);
    assert.equal(controller.hasSource, false);
    controller.setTrackSource({ url: 'https://example.test/direct' }, a);
    assert.equal(controller.hasSource, true);
});
