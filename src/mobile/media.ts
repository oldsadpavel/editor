import { registerPlugin } from '@capacitor/core';
import { apiUpload } from './auth';
import { log } from './log';
import { PUBLIC } from './public-mode';

/**
 * Pictures from the phone into a chat: the clipboard (native plugin Clip) and picked files. Photos are shrunk on the
 * phone (≤ 1600 px, JPEG) before they go to the PC — a 5 MB photo would be dozens of frames through Insider.
 */

const Clip = registerPlugin<{ readImage(): Promise<{ dataUrl: string }> }>('Clip');

const MAX_SIDE = 1600;

function blobToDataUrl(b: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result));
    r.onerror = () => reject(r.error);
    r.readAsDataURL(b);
  });
}

/** An image data URL made smaller (JPEG) when it is big; other data as is. */
export async function shrink(dataUrl: string): Promise<string> {
  if (!/^data:image\/(png|jpe?g|webp|bmp|heic|heif)/i.test(dataUrl)) return dataUrl;
  const img = new Image();
  img.src = dataUrl;
  await img.decode().catch(() => undefined);
  if (!img.naturalWidth) return dataUrl;
  const k = Math.min(1, MAX_SIDE / Math.max(img.naturalWidth, img.naturalHeight));
  if (k === 1 && dataUrl.length < 600_000) return dataUrl;
  const c = document.createElement('canvas');
  c.width = Math.round(img.naturalWidth * k);
  c.height = Math.round(img.naturalHeight * k);
  c.getContext('2d')!.drawImage(img, 0, 0, c.width, c.height);
  return c.toDataURL('image/jpeg', 0.85);
}

/** Attachments of Insider «ИИ-чат»: per file (the server allows the same). */
export const ATTACH_MAX = 25 * 1024 * 1024;
/** Up to this size a file goes to the PC in socket frames; bigger ones through Insider's temporary storage. */
const VIA_SOCKET_MAX = 1_500_000;

/**
 * attach:saveBlob of the editor (bytes, type, file name) → the PC saves it into its attachments and returns the path.
 * Small files: attach:saveDataUrl in frames. Big ones (web build): upload to Insider, the PC fetches them (attach:fetch).
 */
export async function saveBlob(rpc: (ch: string, args: unknown[]) => Promise<any>, bytes: Uint8Array, type: string, name?: string) {
  if (bytes.length > ATTACH_MAX) throw new Error(`Файл «${name || 'без имени'}» больше 25 МБ (${(bytes.length / 1048576).toFixed(1)} МБ)`);
  const mime = type || 'application/octet-stream';
  const blob = new Blob([bytes as BlobPart], { type: mime });
  // (the Android app's own link has no attach:fetch — it keeps sending frames)
  if (PUBLIC && bytes.length > VIA_SOCKET_MAX && !/^image\/(png|jpe?g|webp|bmp)/i.test(mime)) {
    const form = new FormData();
    form.append('file', blob, name || 'file');
    const up = await apiUpload('/api/editor/public/upload', form);
    return rpc('attach:fetch', [up.id, up.name || name || 'file']);
  }
  const url = await shrink(await blobToDataUrl(blob));
  // a big picture was made JPEG on the way: the name follows
  const named = name && url.startsWith('data:image/jpeg') && !/^image\/jpe?g/.test(mime) ? name.replace(/\.[^.]+$/, '') + '.jpg' : name;
  return rpc('attach:saveDataUrl', named ? [url, named] : [url]);
}

/** «📋 Картинка»: the clipboard image saved on the PC; returns its path. */
export async function pasteImage(rpc: (ch: string, args: unknown[]) => Promise<any>): Promise<string | null> {
  let dataUrl: string | null = null;
  const cap = (window as any).Capacitor;
  if (cap?.isNativePlatform?.()) dataUrl = (await Clip.readImage()).dataUrl;
  else {
    // a browser (tests): the async clipboard API
    for (const item of await navigator.clipboard.read()) {
      const t = item.types.find((x) => x.startsWith('image/'));
      if (t) {
        dataUrl = await blobToDataUrl(await item.getType(t));
        break;
      }
    }
  }
  if (!dataUrl) throw new Error('В буфере обмена нет картинки');
  try {
    return await rpc('attach:saveDataUrl', [await shrink(dataUrl)]);
  } catch (e: any) {
    log('error', 'Картинка из буфера: ' + e.message);
    throw e;
  }
}
