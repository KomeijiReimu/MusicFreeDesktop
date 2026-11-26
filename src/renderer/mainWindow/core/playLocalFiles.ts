import i18n from '@infra/i18n/renderer';
import localMusic from '@infra/localMusic/renderer';
import { showToast } from '@renderer/mainWindow/components/ui/Toast';
import trackPlayer from './trackPlayer';

/** 系统「打开方式」：插到当前歌曲之后，播放第一首可读歌曲。 */
export async function playLocalFiles(paths: string[]): Promise<void> {
    const { musicItems, failures } = await localMusic.importPaths(paths);
    if (failures.length > 0) {
        console.warn('[playLocalFiles] Import failures', failures);
    }
    if (musicItems.length === 0) {
        showToast(i18n.t('local_music.no_playable_files'), { type: 'warn' });
        return;
    }
    trackPlayer.addNext(musicItems);
    if (failures.length > 0) {
        showToast(
            i18n.t('local_music.import_partial', {
                count: musicItems.length,
                failed: failures.length,
            }),
            { type: 'warn' },
        );
    }
    await trackPlayer.playMusic(musicItems[0]);
}
