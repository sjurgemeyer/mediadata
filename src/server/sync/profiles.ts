import type { Db } from '../db/index.js';
import type { PlexItem } from '../plex/types.js';
import type { ViewerProfile } from '../profiles.js';
import type { SyncLogger } from './service.js';

export interface SyncedLibrary {
    id: number;
    key: string;
    type: string;
}

const positiveOrNull = (value: unknown): number | null => {
    const number = Number(value);
    return Number.isFinite(number) && number > 0 ? number : null;
};

const isWatched = (item: PlexItem): boolean =>
    positiveOrNull(item.viewCount) !== null || positiveOrNull(item.lastViewedAt) !== null || positiveOrNull(item.viewedLeafCount) !== null;

// Show fields that change whenever the profile's watched episodes do
const watchSignature = (show: PlexItem): string =>
    [show.updatedAt, show.leafCount, show.viewedLeafCount, show.lastViewedAt].map(value => value ?? '').join('|');

// Copies one profile's watched state out of Plex: which titles they have watched, and which episodes of the
// shows they have started. Only watched titles and episodes are stored; the rest count as unwatched. The
// titles and episodes themselves come from the main sync, which runs first.
export class ProfileWatchSync {
    private readonly statements;

    constructor(private readonly db: Db, private readonly log: SyncLogger, private readonly concurrency: number) {
        this.statements = {
            libraryItems: db.prepare('SELECT id, rating_key AS ratingKey FROM items WHERE library_id = ?'),
            stored: db.prepare(`
                SELECT w.item_id AS itemId, w.episodes_signature AS signature
                FROM profile_items w JOIN items i ON i.id = w.item_id
                WHERE w.profile_id = ? AND i.library_id = ?`),
            upsert: db.prepare(`
                INSERT INTO profile_items (profile_id, item_id, view_count, last_viewed_at, viewed_leaf_count)
                VALUES (@profileId, @itemId, @viewCount, @lastViewedAt, @viewedLeafCount)
                ON CONFLICT (profile_id, item_id) DO UPDATE SET
                    view_count = excluded.view_count, last_viewed_at = excluded.last_viewed_at,
                    viewed_leaf_count = excluded.viewed_leaf_count`),
            remove: db.prepare('DELETE FROM profile_items WHERE profile_id = ? AND item_id = ?'),
            removeEpisodes: db.prepare(`
                DELETE FROM profile_episodes
                WHERE profile_id = ? AND episode_id IN (SELECT id FROM episodes WHERE show_id = ?)`),
            showEpisodes: db.prepare('SELECT id, rating_key AS ratingKey FROM episodes WHERE show_id = ?'),
            insertEpisode: db.prepare(`
                INSERT OR REPLACE INTO profile_episodes (profile_id, episode_id, view_count, last_viewed_at)
                VALUES (?, ?, ?, ?)`),
            markEpisodesListed: db.prepare('UPDATE profile_items SET episodes_signature = ? WHERE profile_id = ? AND item_id = ?')
        };
    }

    // Returns how many requests to Plex failed. What a failed request would have updated keeps its previous
    // state and is fetched again on the next sync.
    async run(profile: ViewerProfile, libraries: SyncedLibrary[]): Promise<number> {
        let visible: Set<string | undefined>;
        try {
            visible = new Set((await profile.plex.libraries()).map(directory => directory.key));
        } catch (error) {
            this.log.warn({ err: error, profile: profile.name }, 'could not read the profile\'s libraries; check its token');
            return 1;
        }
        let failures = 0;
        for (const library of libraries) {
            // A library the profile isn't shared has nothing watched in it
            if (!visible.has(library.key)) {
                this.writeLibrary(profile.id, library, []);
                continue;
            }
            try {
                const listing = await profile.plex.libraryItems(library.key);
                const shows = this.writeLibrary(profile.id, library, listing);
                failures += await this.syncEpisodes(profile, shows);
            } catch (error) {
                failures++;
                this.log.warn({ err: error, profile: profile.name, library: library.key }, 'profile listing failed');
            }
        }
        return failures;
    }

    // Stores the watched titles of a library listing and returns the shows whose watched episodes need (re)fetching
    private writeLibrary(profileId: number, library: SyncedLibrary, listing: PlexItem[]) {
        const itemIds = new Map((this.statements.libraryItems.all(library.id) as { id: number; ratingKey: string }[])
            .map(row => [row.ratingKey, row.id]));
        const stored = new Map((this.statements.stored.all(profileId, library.id) as { itemId: number; signature: string | null }[])
            .map(row => [row.itemId, row.signature]));
        const shows: { id: number; ratingKey: string; signature: string }[] = [];
        this.db.transaction(() => {
            for (const item of listing) {
                const itemId = item.ratingKey ? itemIds.get(item.ratingKey) : undefined;
                if (itemId === undefined || !isWatched(item)) continue;
                this.statements.upsert.run({
                    profileId,
                    itemId,
                    viewCount: positiveOrNull(item.viewCount),
                    lastViewedAt: positiveOrNull(item.lastViewedAt),
                    viewedLeafCount: positiveOrNull(item.viewedLeafCount)
                });
                const signature = watchSignature(item);
                if (library.type === 'show' && stored.get(itemId) !== signature) {
                    shows.push({ id: itemId, ratingKey: item.ratingKey!, signature });
                }
                stored.delete(itemId);
            }
            // Anything left in `stored` is no longer watched, or no longer visible to the profile
            for (const itemId of stored.keys()) {
                this.statements.removeEpisodes.run(profileId, itemId);
                this.statements.remove.run(profileId, itemId);
            }
        })();
        return shows;
    }

    private async syncEpisodes(profile: ViewerProfile, shows: { id: number; ratingKey: string; signature: string }[]): Promise<number> {
        let failures = 0;
        let next = 0;
        const worker = async () => {
            while (next < shows.length) {
                const show = shows[next++];
                try {
                    const watched = (await profile.plex.episodes(show.ratingKey)).filter(isWatched);
                    this.db.transaction(() => {
                        const episodeIds = new Map((this.statements.showEpisodes.all(show.id) as { id: number; ratingKey: string }[])
                            .map(row => [row.ratingKey, row.id]));
                        this.statements.removeEpisodes.run(profile.id, show.id);
                        let complete = true;
                        for (const episode of watched) {
                            const episodeId = episode.ratingKey ? episodeIds.get(episode.ratingKey) : undefined;
                            if (episodeId === undefined) {
                                complete = false;
                                continue;
                            }
                            this.statements.insertEpisode.run(profile.id, episodeId, positiveOrNull(episode.viewCount), positiveOrNull(episode.lastViewedAt));
                        }
                        // A watched episode the main sync hasn't stored yet is picked up once it has
                        if (complete) this.statements.markEpisodesListed.run(show.signature, profile.id, show.id);
                    })();
                } catch (error) {
                    failures++;
                    this.log.warn({ err: error, profile: profile.name, ratingKey: show.ratingKey }, 'profile episode listing failed');
                }
            }
        };
        await Promise.all(Array.from({ length: Math.min(this.concurrency, shows.length) }, worker));
        return failures;
    }
}
