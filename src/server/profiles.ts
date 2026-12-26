import type { Db } from './db/index.js';
import { PlexClient } from './plex/client.js';

// Someone with their own watched state on the Plex server. The owner is the account PLEX_TOKEN belongs to:
// their state is stored on the titles themselves, and everyone else's in the profile tables beside them.
export interface Profile {
    id: number;
    name: string;
}

// A profile other than the owner, with access to Plex as that person
export interface ViewerProfile extends Profile {
    plex: PlexClient;
}

export const ownerProfileId = 0;

export class Profiles {
    readonly viewers: ViewerProfile[];

    // Brings the stored profiles in line with the configured ones. Removing a profile from the
    // configuration deletes its watched state.
    constructor(db: Db, private readonly ownerName: string, configured: { name: string; token: string }[], plexUrl: string) {
        const names = new Set(configured.map(profile => profile.name));
        db.transaction(() => {
            const add = db.prepare('INSERT OR IGNORE INTO profiles (name) VALUES (?)');
            for (const name of names) add.run(name);
            const remove = db.prepare('DELETE FROM profiles WHERE id = ?');
            for (const row of db.prepare('SELECT id, name FROM profiles').all() as Profile[]) {
                if (!names.has(row.name)) remove.run(row.id);
            }
        })();
        const ids = new Map((db.prepare('SELECT id, name FROM profiles').all() as Profile[]).map(row => [row.name, row.id]));
        this.viewers = configured.map(({ name, token }) => ({ id: ids.get(name)!, name, plex: new PlexClient({ url: plexUrl, token }) }));
    }

    // The owner first, then the others in the order they are configured
    list(): Profile[] {
        return [{ id: ownerProfileId, name: this.ownerName }, ...this.viewers.map(({ id, name }) => ({ id, name }))];
    }

    viewer(id: number): ViewerProfile | undefined {
        return this.viewers.find(profile => profile.id === id);
    }

    has(id: number): boolean {
        return id === ownerProfileId || !!this.viewer(id);
    }
}
