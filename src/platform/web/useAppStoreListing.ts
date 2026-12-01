/**
 * The live App Store listing's address, null until there is one. By default only an iPhone or iPad
 * browser asks; `anyDevice` asks on every device (the "Add your phone" page links the listing for
 * the phone beside a computer too).
 */
import { useEffect, useState } from 'react';
import { fetchAppStoreListing } from './appStoreListing';
import { isIosBrowser } from './webDevice';

export function useAppStoreListing(options: { anyDevice?: boolean } = {}): string | null {
    const anyDevice = options.anyDevice === true;
    const [url, setUrl] = useState<string | null>(null);
    useEffect(() => {
        if (!anyDevice && !isIosBrowser()) return;
        let active = true;
        void fetchAppStoreListing().then(found => { if (active) setUrl(found); });
        return () => { active = false; };
    }, [anyDevice]);
    return url;
}
