/**
 * Unificazione dei titoli degli stream: logica pura, separata dall'handler
 * per poterla testare senza il server.
 */
import type { Stream } from 'stremio-addon-sdk';
import { PROVIDERS } from '../providers/registry.js';

/** Slug del nome provider: 'Esempio TV' -> 'esempiotv'. */
function providerSlug(label: string): string {
    const slug = String(label || '').toLowerCase().trim().replace(/[^a-z0-9]+/g, '');
    return slug || 'provider';
}

export function unifyStreams(original: Stream[], providerLabelName: string): Stream[] {
    const providerKey = providerSlug(providerLabelName);
    const seenUrls = new Set<string>();
    return original.map(st => {
        const url = (st as any).url || '';
        const rawTitle: string = (st.title || '').toString();
        const lines = rawTitle.split('\n');
        let baseLine = lines[0] || '';
        // Remove duplicated leading icons / tags
        baseLine = baseLine.replace(/^\s*[🎬🎞️]\s*/, '');
        for (let i = 0; i < 3; i++) baseLine = baseLine.replace(/^\s*\[[^\]]+\]\s*/, '').trim();
        // Strip language markers or bullet language artifacts from base line
        baseLine = baseLine
            .replace(/\s*[•▪]\s*\[?(?:SUB\s*ITA|SUB|ITA)\]?/ig, '')
            .replace(/\s*\[(?:SUB\s*ITA|SUB|ITA)\]/ig, '')
            .replace(/\s*\b(ITA|SUB)\b/ig, '')
            .replace(/\s{2,}/g, ' ') // collapse spaces
            .trim();
        // Rimuove marker residui attaccati al titolo e icone di lock.
        baseLine = baseLine
            .replace(/\[(?:SUB\s*ITA|SUB|ITA)\]/ig, '')
            .replace(/🔒|🔓FHD?|🔓/g, '')
            .replace(/\s{2,}/g, ' ')
            .replace(/\s+$/, '')
            .trim();
        // Lingua: ITA solo se il titolo lo dichiara, altrimenti SUB.
        const isIta = /\b(?:ita|multi|dub)\b|\[(?:ita|multi|dub)\]/i.test(rawTitle);
        // Proxy detection (broadened):
        //  - /proxy/ path segment
        //  - presence of api_password= (EasyProxy wrapper)
        //  - behaviorHints.proxyHeaders flag
        const proxyOn = /\/proxy\//i.test(url)
            || /\/extractor\//i.test(url)
            || /api_password=/i.test(url);
        let sizeHuman: string | undefined; // already formatted (e.g. 1.58Gb / 850MB)
        let resHuman: string | undefined;  // e.g. 1080p
        // Try to parse existing size/res lines produced by extractors (line starting with 💾)
        // Patterns we expect from extractors: "💾 <SIZE> • <RES>", "💾 <SIZE>", "💾 <SIZE> • <somethingp>", or combined tokens separated by spaces or bullets.
        for (const l of lines) {
            if (/^\s*💾/i.test(l)) {
                // Remove leading icon
                let rest = l.replace(/^\s*💾\s*/, '').trim();
                // Split by separators (bullet • or whitespace)
                const parts = rest.split(/\s*[•|]\s*|\s+/).filter(Boolean);
                // Heuristics: first part maybe size (contains MB/GB), any part matching \d{3,4}p is resolution
                for (const p of parts) {
                    if (!sizeHuman && /([0-9]+(?:\.[0-9]+)?\s*(?:GB|MB))/i.test(p)) sizeHuman = p.replace(/gb$/i, 'GB').replace(/mb$/i, 'MB');
                    if (!resHuman && /^(\d{3,4})p$/i.test(p)) resHuman = p.toLowerCase();
                }
            }
        }
        // If resolution appears split like "1080p" inside raw title second line without 💾, catch it
        if (!resHuman) {
            const m = rawTitle.match(/\b(\d{3,4})p\b/);
            if (m) resHuman = m[1] + 'p';
        }
        // Assemble lines manually per new spec:
        // 1 Title (🎞️)
        // 2 Language line 🎧 ITA|SUB
        // 3 Size/Res line (📦 <SIZE> 🖥️ <RES> | only if at least one present)
        // 4 Proxy line 🛡️ Proxy (ON|OFF)
        // (Provider label removed from multiline)
        const outLines: string[] = [];
        outLines.push(`🎞️ ${baseLine}`);
        outLines.push(`🎧 ${isIta ? 'ITA' : 'SUB'}`);
        // Build size/res combined line before proxy if present
        let sizeResLine = '';
        if (sizeHuman && resHuman) {
            sizeResLine = `📦 ${sizeHuman} 🖥️ ${resHuman}`;
        } else if (sizeHuman) {
            sizeResLine = `📦 ${sizeHuman}`;
        } else if (resHuman) {
            sizeResLine = `🖥️ ${resHuman}`; // resolution only
        }
        if (sizeResLine) outLines.push(sizeResLine);
        outLines.push(`🛡️ Proxy (${proxyOn ? 'ON' : 'OFF'})`);
        const unifiedTitle = outLines.join('\n');
        const lang = isIta ? 'ita' : 'sub';
        const mode = proxyOn ? 'proxy' : 'std';
        const bingeGroup = `${providerKey}-${mode}-${lang}`;
        const existingHints = { ...((st as any).behaviorHints || {}) };
        if (proxyOn) {
            delete existingHints.notWebReady;
            delete existingHints.proxyHeaders;
        }
        const mergedHints = { ...existingHints, bingeGroup };
        return { ...st, title: unifiedTitle, name: (st as any).name || providerLabelName, behaviorHints: mergedHints } as Stream;
    }).filter(st => {
        const url = (st as any).url;
        if (!url) return true;
        if (seenUrls.has(url)) return false;
        seenUrls.add(url);
        return true;
    });
}

/** Posizione del provider nel registro: indice+1, 50 se sconosciuto. */
export function providerRank(label: string): number {
    const wanted = String(label || '').trim().toLowerCase();
    if (!wanted) return 50;
    const index = PROVIDERS.findIndex(p => p.descriptor.label.trim().toLowerCase() === wanted);
    return index >= 0 ? index + 1 : 50;
}
