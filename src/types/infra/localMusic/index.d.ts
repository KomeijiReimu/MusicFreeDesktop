import type { IMusicItemSlim } from '@appTypes/infra/musicSheet';

/** 音频文件的编码信息；未知字段保持缺省。 */
export interface IAudioFormat {
    /** 原始音频格式的编码名，或本地库列表中的编码短名。 */
    codec?: string;
    container?: string;
    lossless?: boolean;
    /** bits/sec */
    bitrate?: number;
    /** Hz */
    sampleRate?: number;
    bitsPerSample?: number;
    /** 原始音频格式的声道数。 */
    numberOfChannels?: number;
    /** 本地库列表中编码摘要的声道数。 */
    channels?: number;
    /** seconds */
    duration?: number;
}

/** IPC 可传输的标签值；图片等二进制用 { type: 'binary', byteLength } 描述。 */
export type MetadataValue =
    string | number | boolean | null | MetadataValue[] | { [key: string]: MetadataValue };

export interface ILocalMusicMetadata {
    filePath: string;
    fileSize: number;
    /** ms timestamp，保留文件系统精度 */
    fileMtime: number;
    format: IAudioFormat;
    common: Record<string, MetadataValue>;
    native: Record<string, MetadataValue>;
    /** 首张封面的 data URI */
    artwork?: string;
    /** 数据库展示标签，与文件原始标签分开。 */
    libraryTags?: { title: string; artist: string; album: string };
}

export interface ILocalMusicTagWriteResult {
    fileTagWritten: boolean;
    tagWarning: string | null;
}

/**
 *
 * 继承 IMusicItemSlim 的 7 个字段（platform, id, title, artist, album, duration, artwork），
 * 其中 `id` 对应 DB 列 `music_id`，在扫描时确定：
 * - App 下载的歌 → 原始 id（通过 download_path 反查）
 * - 纯本地歌 → filePath
 */
export interface ILocalMusicItem extends IMusicItemSlim {
    /** 文件绝对路径（DB 主键） */
    filePath: string;
    /** 所在文件夹路径 */
    folder: string;
    /** 文件大小（字节） */
    fileSize: number | null;
    /** 文件修改时间（ms timestamp） */
    fileMtime: number | null;
    /** 所属扫描文件夹 ID */
    scanFolderId: string;
    /** 入库时间 */
    createdAt: number;
    /** 原始音频格式缓存，独立于列表使用的编码摘要。 */
    format?: IAudioFormat | null;
    /** format 对应的精确 mtime，不改变扫描的整数 mtime 比较约定。 */
    formatFileMtime?: number;
    /** 编码短名；NULL 表示尚未解析，空字符串表示已解析但未识别 */
    codec: string | null;
    lossless: number | null;
    bitrate: number | null;
    sampleRate: number | null;
    bitsPerSample: number | null;
    channels: number | null;
}

/** 扫描文件夹 */
export interface IScanFolder {
    id: string;
    folderPath: string;
    lastScanAt: number | null;
    createdAt: number;
}

/** 扫描进度 */
export interface IScanProgress {
    phase: 'discovering' | 'diffing' | 'parsing' | 'done';
    scanned: number;
    total: number;
    current?: string;
    failed?: number;
    failures?: IScanFailure[];
}

export interface IScanFailure {
    filePath: string;
    reason: string;
}

export interface ILocalMusicImportResult {
    /** 轻量歌曲信息；播放时再按需读取封面和歌词。 */
    musicItems: IMusic.IMusicItem[];
    failures: IScanFailure[];
}

export interface ILocalMusicDirectoriesResult {
    directories: string[];
    failures: IScanFailure[];
}

/** 扫描结果摘要 */
export interface IScanResult {
    added: number;
    updated: number;
    removed: number;
    unchanged: number;
    elapsed: number;
    failed: number;
    failures: IScanFailure[];
}

/** 文件信息（扫描引擎产出） */
export interface IFileInfo {
    filePath: string;
    size: number;
    mtime: number;
}

/** 目录发现结果 */
export interface IDiscoverResult {
    files: IFileInfo[];
    /** 读取失败的目录（无权限、设备已断开等） */
    unreadableDirs: string[];
    /** stat 失败的文件不能视为已删除。 */
    unreadableFiles: string[];
    failures: IScanFailure[];
}

/** 增量 diff 结果 */
export interface IDiffResult {
    added: IFileInfo[];
    changed: IFileInfo[];
    removed: string[];
    unchanged: number;
    /** 未变更但尚未解析编码参数（codec 为 NULL）的文件路径 */
    missingFormat: string[];
}
