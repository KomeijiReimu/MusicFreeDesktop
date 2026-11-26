/**
 * localMusic — Renderer 层
 *
 * 职责：
 * - 封装 Preload Bridge，提供类型安全的 API
 * - getAllMusicItems 异步（走 IPC），数据由 Store 层缓存
 * - 扫描操作保持异步 IPC
 */

import { CONTEXT_BRIDGE_KEY } from './common/constant';
import type {
    IAudioFormat,
    ILocalMusicMetadata,
    ILocalMusicImportResult,
    ILocalMusicDirectoriesResult,
    ILocalMusicTagWriteResult,
    IScanFolder,
    IScanProgress,
    IScanResult,
} from '@appTypes/infra/localMusic';

// ─── Preload Bridge ───

interface IMod {
    getAllMusicItems(): Promise<IMusic.IMusicItem[]>;
    getAudioInfo(filePath: string): Promise<IAudioFormat>;
    getMetadata(filePath: string): Promise<ILocalMusicMetadata>;
    importPaths(paths: string[]): Promise<ILocalMusicImportResult>;
    getDirectories(paths: string[]): Promise<ILocalMusicDirectoriesResult>;

    getScanFolders(): Promise<IScanFolder[]>;
    syncScanFolders(folderPaths: string[]): Promise<IScanResult>;

    deleteItems(musicBases: IMedia.IMediaBase[]): Promise<void>;

    onLibraryChanged(cb: () => void): () => void;
    onScanProgress(cb: (progress: IScanProgress) => void): () => void;

    updateMusicItemMetadata(
        filePath: string,
        meta: { title: string; artist: string; album: string },
    ): Promise<ILocalMusicTagWriteResult>;
    canWriteTags(filePath: string): Promise<boolean>;
}

const mod = window[CONTEXT_BRIDGE_KEY as any] as unknown as IMod;

// ─── LocalMusicRenderer ───

class LocalMusicRenderer {
    public importPaths(paths: string[]): Promise<ILocalMusicImportResult> {
        return mod.importPaths(paths);
    }

    public getDirectories(paths: string[]): Promise<ILocalMusicDirectoriesResult> {
        return mod.getDirectories(paths);
    }

    public getAudioInfo(filePath: string): Promise<IAudioFormat> {
        return mod.getAudioInfo(filePath);
    }

    public getMetadata(filePath: string): Promise<ILocalMusicMetadata> {
        return mod.getMetadata(filePath);
    }

    /** No-op：保持 bootstrap 调用兼容 */
    async setup() {}

    // ─── 全量歌曲（异步 IPC） ───

    public getAllMusicItems(): Promise<IMusic.IMusicItem[]> {
        return mod.getAllMusicItems();
    }

    // ─── 删除 ───

    /**
     * 将本地歌曲文件移至回收站并删除 local_music DB 记录。
     * 仅处理 platform === LOCAL_PLUGIN_NAME 的项。
     */
    public deleteItems(musicBases: IMedia.IMediaBase[]): Promise<void> {
        return mod.deleteItems(musicBases);
    }

    // ─── 事件 ───

    public onLibraryChanged(cb: () => void): () => void {
        return mod.onLibraryChanged(cb);
    }

    public onScanProgress(cb: (progress: IScanProgress) => void): () => void {
        return mod.onScanProgress(cb);
    }

    // ─── 编辑元数据 ───

    /**
     * 更新本地歌曲的标题、艺术家、专辑。
     * 仅对 platform === LOCAL_PLUGIN_NAME 的歌曲有效。
     * 修改后会触发 LIBRARY_CHANGED 广播，UI 自动刷新。
     *
     * @returns 文件标签写入结果；失败原因不影响数据库展示标签的保存。
     */
    public updateMusicItemMetadata(
        filePath: string,
        meta: { title: string; artist: string; album: string },
    ): Promise<ILocalMusicTagWriteResult> {
        return mod.updateMusicItemMetadata(filePath, meta);
    }

    /** 该文件能否写入标签（不能时修改只保存到数据库） */
    public canWriteTags(filePath: string): Promise<boolean> {
        return mod.canWriteTags(filePath);
    }

    // ─── 扫描文件夹管理 ───

    public getScanFolders(): Promise<IScanFolder[]> {
        return mod.getScanFolders();
    }

    /**
     * 同步扫描文件夹列表并触发扫描。
     * 主进程会与 DB 做 diff：新增的插入、移除的删除、保留的 rescan。
     */
    public syncScanFolders(folderPaths: string[]): Promise<IScanResult> {
        return mod.syncScanFolders(folderPaths);
    }
}

const localMusic = new LocalMusicRenderer();
export default localMusic;
