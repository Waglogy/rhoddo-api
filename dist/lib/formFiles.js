// Links to the private images people attached to registration forms, for hosts and admins.
import { formImageKeys } from './eventForms.js';
import { publicApiBase } from './serialize.js';
import { privateFormImageUrl } from './storage.js';
/** The API address a browser can reach, for images kept on this server's disk. */
export const apiBaseFor = (req) => publicApiBase() || `${req.protocol}://${req.get('host')}`;
/** key -> link that works for `seconds`, for every image in these stored answers. */
export async function formFileUrls(stored, apiBase, seconds = 60 * 60) {
    const keys = new Set(stored.flatMap((s) => formImageKeys(typeof s === 'string' ? JSON.parse(s) : s)));
    const out = {};
    await Promise.all([...keys].map(async (key) => {
        const url = await privateFormImageUrl(key, apiBase, seconds);
        if (url)
            out[key] = url;
    }));
    return out;
}
