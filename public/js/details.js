// Title and person detail pages, shown over the main page. Loaded after components.js.
// People and titles on these pages open the shared popup, whose links lead to their pages. Their links keep
// #/item/<id> and #/person/<id> hrefs, so middle-click still opens a new tab.

const creditKindLabels = { director: 'Director', writer: 'Writer', actor: 'Actor' };
// Order of a person's roles on one title
const creditKindOrder = ['director', 'writer', 'actor'];

const detailHref = (kind, id) => `#/${kind}/${id}`;

// Loads a detail resource whenever the id changes, ignoring responses for an id that is no longer shown
const detailLoader = (urlFor) => ({
    data: function() {
        return { detail: null, loading: true, error: null };
    },
    computed: {
        profileId: function() {
            return profileStore.selectedId;
        }
    },
    watch: {
        id: { immediate: true, handler: 'load' },
        // Watched marks belong to the profile
        profileId: 'load'
    },
    methods: {
        load: async function() {
            const id = this.id;
            const profileId = this.profileId;
            this.loading = true;
            this.error = null;
            try {
                const response = await fetch(withProfile(urlFor(id)));
                if (!response.ok) throw new Error(response.status === 404 ? 'Not found; it may have been removed from Plex' : `The server returned ${response.status}`);
                const detail = await response.json();
                if (id !== this.id || profileId !== this.profileId) return;
                this.detail = Object.freeze(detail);
            } catch (error) {
                if (id === this.id && profileId === this.profileId) this.error = error.message;
            } finally {
                if (id === this.id && profileId === this.profileId) this.loading = false;
            }
        },
        href: detailHref,
        hideBrokenImage,
        formatRating,
        ratingClass,
        showPopup,
        hidePopup,
        pinPopup
    }
});

const pluralize = (count, noun) => `${count.toLocaleString()} ${noun}${count === 1 ? '' : 's'}`;

// Popup for a person credited on a title: their name, character and episode count, with a filter by them
const creditPopup = (credit) => ({
    kind: 'person',
    id: credit.personId,
    image: credit.hasThumb ? personImageUrl(credit.personId, credit.imageVersion, 320) : null,
    lines: [credit.name]
        .concat(credit.character ? [`as ${credit.character}`] : [])
        .concat(credit.episodeCount ? [pluralize(credit.episodeCount, 'episode')] : []),
    filter: { field: credit.kind, name: credit.name }
});

// "2015-03-09" -> the viewer's local date format, without shifting the day across time zones
const formatAirDate = (date) => {
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date || '');
    return match ? new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3])).toLocaleDateString() : '–';
};

const episodeCode = (episode) =>
    episode.season === null ? `E${episode.episode ?? '?'}` : `S${String(episode.season).padStart(2, '0')}E${String(episode.episode ?? 0).padStart(2, '0')}`;

// People credited on a title, in order, with photos. Actors add their characters; showEpisodes adds how many
// episodes credit each person.
Vue.component('credit-table', {
    props: {
        credits: { type: Array, required: true },
        nameHeader: { type: String, default: 'Actor' },
        showRole: { type: Boolean, default: false },
        showEpisodes: { type: Boolean, default: false }
    },
    methods: {
        photoUrl: function(credit, width) {
            return credit.hasThumb ? personImageUrl(credit.personId, credit.imageVersion, width) : null;
        },
        href: detailHref,
        hideBrokenImage,
        creditPopup,
        showPopup,
        hidePopup,
        pinPopup
    },
    template: `
        <table class="comparison-table detail-table">
            <thead>
                <tr><th class="numeric">#</th><th>{{ nameHeader }}</th><th v-if="showRole">Role</th><th v-if="showEpisodes" class="numeric">Episodes</th></tr>
            </thead>
            <tbody>
                <tr v-for="(credit, index) in credits" :key="credit.personId">
                    <td class="numeric rank">{{ index + 1 }}</td>
                    <td>
                        <a class="detail-name-link" :href="href('person', credit.personId)" @click.prevent="pinPopup($event, creditPopup(credit))"
                            @mouseenter="showPopup($event, creditPopup(credit))" @mouseleave="hidePopup">
                            <img v-if="credit.hasThumb" class="detail-row-photo" :src="photoUrl(credit, 80)" alt="" loading="lazy" @error="hideBrokenImage">
                            <span v-else class="detail-row-photo placeholder" aria-hidden="true"></span>
                            {{ credit.name }}
                        </a>
                    </td>
                    <td v-if="showRole" class="detail-role">{{ credit.character || '' }}</td>
                    <td v-if="showEpisodes" class="numeric">{{ credit.episodeCount ? credit.episodeCount.toLocaleString() : '–' }}</td>
                </tr>
            </tbody>
        </table>`
});

// Plex players, shared by every title page so the list is fetched once and the chosen player is remembered
const selectedPlayerStorageKey = 'mediadata.playerId';
const playerStore = Vue.observable({
    players: null,
    loading: false,
    error: null,
    selectedId: storage.get(selectedPlayerStorageKey) || ''
});

// The server's explanation of a failed request, when it gave one
const responseError = async (response) => {
    const body = await response.json().catch(() => null);
    return new Error((body && body.error) || `The server returned ${response.status}`);
};

const loadPlayers = async () => {
    if (playerStore.loading) return;
    playerStore.loading = true;
    playerStore.error = null;
    try {
        const response = await fetch('/api/players');
        if (!response.ok) throw await responseError(response);
        const { players } = await response.json();
        playerStore.players = players;
        // Keep the remembered player while it is listed; otherwise fall back to the first one, which is
        // an available one when there is any
        if (players.length && !players.some(player => player.id === playerStore.selectedId)) playerStore.selectedId = players[0].id;
    } catch (error) {
        playerStore.error = error.message;
    } finally {
        playerStore.loading = false;
    }
};

// How often to look again while the chosen player is unavailable: a player takes a while to reappear after waking
const playerRecheckMs = 8000;

const selectedPlayer = () => (playerStore.players || []).find(player => player.id === playerStore.selectedId) || null;

const selectPlayer = (playerId) => {
    playerStore.selectedId = playerId;
    storage.set(selectedPlayerStorageKey, playerId);
};

const playerLabel = (player) => {
    const name = player.product && player.product !== player.name ? `${player.name} (${player.product})` : player.name;
    return player.available ? name : `${name} (not currently available)`;
};

// Starts a title on the chosen player, as the chosen profile. Resolves to what to tell the viewer.
const startPlayback = async (itemId) => {
    const playerId = playerStore.selectedId;
    try {
        const response = await fetch(`/api/items/${itemId}/play`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ playerId, ...profileField() })
        });
        if (!response.ok) {
            // A player that has gone away since the list was loaded shouldn't stay on offer
            if (response.status === 404) loadPlayers();
            throw await responseError(response);
        }
        storage.set(selectedPlayerStorageKey, playerId);
        const started = await response.json();
        // Plex decides whose history a playback lands in; say so when it isn't the chosen profile's
        return { failed: false, message: `Playing on ${started.player.name}${started.asOwner ? `, as ${profileStore.profiles[0].name}: Plex would not start it for this profile` : ''}` };
    } catch (error) {
        return { failed: true, message: error.message };
    }
};

// Shared by everything that offers playback: the player list, the chosen player, and whether it can play now
const playerState = {
    data: function() {
        return { store: playerStore };
    },
    computed: {
        players: function() {
            return this.store.players || [];
        },
        selected: selectedPlayer,
        unavailable: function() {
            return !!this.selected && !this.selected.available;
        }
    },
    methods: { playerLabel }
};

// "Watching on": the player that Play buttons across the page send movies to. It fetches the player list,
// and keeps looking while the chosen player is unavailable so Play buttons turn on when it shows up.
Vue.component('player-picker', {
    mixins: [playerState],
    created: function() {
        if (!this.store.players) loadPlayers();
        this.recheck = setInterval(() => {
            if (this.unavailable && !document.hidden) loadPlayers();
        }, playerRecheckMs);
    },
    beforeDestroy: function() {
        clearInterval(this.recheck);
    },
    methods: {
        choose: function(event) {
            selectPlayer(event.target.value);
        },
        refresh: loadPlayers
    },
    template: `
        <label class="player-picker" title="The Plex player that Play buttons send a movie to">
            Watching on
            <select v-if="players.length" :value="store.selectedId" aria-label="Plex player" @change="choose">
                <option v-for="player in players" :key="player.id" :value="player.id">{{ playerLabel(player) }}</option>
            </select>
            <span v-else class="player-picker-none">{{ store.loading ? 'looking for players…' : store.error || 'no Plex players found' }}</span>
            <button type="button" class="play-refresh" :disabled="store.loading" title="Look for players again" aria-label="Look for players again" @click.prevent="refresh">&#8635;</button>
        </label>`
});

// A small Play button for a movie in a list, which plays on the player chosen under "Watching on"
Vue.component('play-button', {
    mixins: [playerState],
    props: { itemId: { type: Number, required: true } },
    data: function() {
        return { sending: false, message: null, failed: false };
    },
    computed: {
        hint: function() {
            if (!this.selected) return 'Choose a player under "Watching on" first';
            return this.unavailable ? `${this.selected.name} is not currently available` : `Play on ${this.selected.name}`;
        }
    },
    watch: {
        itemId: function() {
            this.message = null;
        }
    },
    methods: {
        play: async function() {
            const itemId = this.itemId;
            this.sending = true;
            this.message = null;
            const result = await startPlayback(itemId);
            this.sending = false;
            if (itemId !== this.itemId) return;
            this.message = result.message;
            this.failed = result.failed;
        }
    },
    template: `
        <span class="list-play">
            <button type="button" class="list-play-button" :disabled="sending || !selected || unavailable" :title="hint" @click.stop="play">&#9654; {{ sending ? 'Starting…' : 'Play' }}</button>
            <span v-if="message" class="play-note" :class="{ failed: failed }" role="status">{{ message }}</span>
        </span>`
});

// Starts a title on a Plex player: a Play button, the player to use, and the outcome of the last attempt.
// Players seen before stay listed while they are asleep, marked unavailable, with Play disabled.
Vue.component('play-control', {
    mixins: [playerState],
    props: { itemId: { type: Number, required: true } },
    data: function() {
        return { sending: false, message: null, failed: false };
    },
    watch: {
        itemId: function() {
            this.message = null;
        }
    },
    created: function() {
        if (!this.store.players) loadPlayers();
        // Play enables itself once the chosen player shows up again
        this.recheck = setInterval(() => {
            if (this.unavailable && !this.sending && !document.hidden) loadPlayers();
        }, playerRecheckMs);
    },
    beforeDestroy: function() {
        clearInterval(this.recheck);
    },
    methods: {
        selectPlayer: function(event) {
            selectPlayer(event.target.value);
            this.message = null;
        },
        refresh: function() {
            this.message = null;
            loadPlayers();
        },
        play: async function() {
            const itemId = this.itemId;
            this.sending = true;
            this.message = null;
            const result = await startPlayback(itemId);
            this.sending = false;
            if (itemId !== this.itemId) return;
            this.message = result.message;
            this.failed = result.failed;
        }
    },
    template: `
        <div class="play-control">
            <template v-if="players.length">
                <button type="button" class="play-button" :disabled="sending || !selected || unavailable" @click="play">&#9654; {{ sending ? 'Starting…' : 'Play' }}</button>
                <label class="play-on">on
                    <select :value="store.selectedId" :disabled="sending" aria-label="Plex player" @change="selectPlayer">
                        <option v-for="player in players" :key="player.id" :value="player.id">{{ playerLabel(player) }}</option>
                    </select>
                </label>
            </template>
            <span v-else-if="store.loading" class="play-note">Looking for Plex players&hellip;</span>
            <span v-else-if="store.error" class="play-note failed">{{ store.error }}</span>
            <span v-else class="play-note">No Plex players found. Open Plex on the device you want to play on.</span>
            <button type="button" class="play-refresh" :disabled="store.loading" title="Look for players again" aria-label="Look for players again" @click="refresh">&#8635;</button>
            <span v-if="unavailable && !message" class="play-note" role="status">Open Plex on it; Play turns on when it shows up.</span>
            <span v-if="message" class="play-note" :class="{ failed: failed }" role="status">{{ message }}</span>
        </div>`
});

Vue.component('item-detail', {
    mixins: [detailLoader(id => `/api/items/${id}`)],
    props: { id: { type: Number, required: true } },
    computed: {
        isShow: function() {
            return !!this.detail && this.detail.library.type === 'show';
        },
        profileName: function() {
            const profile = profileStore.profiles.find(candidate => candidate.id === profileStore.selectedId);
            return profile ? profile.name : 'you';
        },
        // Directors and writers, each shown as a row of photos; groups with nobody credited are left out.
        // For shows these come from the episodes, most episodes first.
        crew: function() {
            const credits = this.detail ? this.detail.credits : [];
            return [
                { kind: 'director', title: 'Directed by', header: 'Director' },
                { kind: 'writer', title: 'Written by', header: 'Writer' }
            ]
                .map(group => ({ ...group, credits: credits.filter(credit => credit.kind === group.kind) }))
                .filter(group => group.credits.length);
        },
        // Series regulars for shows (credited on the show itself); everyone for movies
        cast: function() {
            return this.detail ? this.detail.credits.filter(credit => credit.kind === 'actor' && credit.showCredit) : [];
        },
        // Actors credited only on some episodes of a show
        guestCast: function() {
            return this.detail ? this.detail.credits.filter(credit => credit.kind === 'actor' && !credit.showCredit) : [];
        },
        // Plex lists the actors of each episode for some shows but not others
        castEpisodeCounts: function() {
            return this.cast.some(credit => credit.episodeCount);
        },
        facts: function() {
            const item = this.detail;
            if (!item) return [];
            const facts = [];
            if (item.contentRating) facts.push(item.contentRating);
            if (this.isShow) {
                if (item.childCount) facts.push(pluralize(item.childCount, 'season'));
                if (item.leafCount) facts.push(pluralize(item.leafCount, 'episode'));
            } else if (item.durationMs) {
                facts.push(formatLength(Math.round(item.durationMs / 60000)));
            }
            if (item.studio) facts.push(item.studio);
            if (item.genres.length) facts.push(item.genres.join(', '));
            return facts;
        },
        posterUrl: function() {
            return this.detail && this.detail.hasThumb ? posterImageUrl(this.detail.id, this.detail.imageVersion, 320) : null;
        },
        imdbUrl: function() {
            return this.detail && this.detail.imdbId ? imdbTitleUrl(this.detail.imdbId) : null;
        }
    },
    data: function() {
        return { marking: false, markError: null };
    },
    watch: {
        detail: function(item) {
            if (item) this.$emit('title', item.title);
        },
        id: function() {
            this.markError = null;
        }
    },
    methods: {
        // Marks the movie watched or unwatched in Plex for the chosen profile, then shows the new state
        // here and, through the changed event, in the library behind this page
        setWatched: async function(watched) {
            const id = this.id;
            this.marking = true;
            this.markError = null;
            try {
                const response = await fetch(`/api/items/${id}/watched`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ watched, ...profileField() })
                });
                if (!response.ok) throw await responseError(response);
                this.$emit('changed');
                if (id === this.id) await this.load();
            } catch (error) {
                if (id === this.id) this.markError = error.message;
            }
            this.marking = false;
        },
        photoUrl: function(credit, width) {
            return credit.hasThumb ? personImageUrl(credit.personId, credit.imageVersion, width) : null;
        },
        formatAirDate,
        episodeCode,
        formatLength,
        episodesWatchedClass,
        formatEpisodesWatched
    },
    template: `
        <div class="detail-body">
            <p v-if="loading && !detail" class="note">Loading&hellip;</p>
            <p v-else-if="error" class="detail-error">{{ error }}</p>
            <template v-if="detail">
                <div class="detail-hero">
                    <img v-if="posterUrl" class="detail-poster" :src="posterUrl" :alt="detail.title + ' poster'" @error="hideBrokenImage">
                    <div class="detail-heading">
                        <h2>{{ detail.title }} <span v-if="detail.year" class="detail-year">({{ detail.year }})</span></h2>
                        <p v-if="facts.length" class="detail-facts">{{ facts.join(' · ') }}</p>
                        <p class="detail-ratings">
                            <span>Audience <strong :class="ratingClass(detail.rating)">{{ formatRating(detail.rating) }}</strong></span>
                            <span v-if="!isShow">Critic <strong :class="ratingClass(detail.criticRating)">{{ formatRating(detail.criticRating) }}</strong></span>
                            <span v-if="isShow">Watched <strong :class="episodesWatchedClass(detail.viewedLeafCount, detail.leafCount)">{{ formatEpisodesWatched(detail.viewedLeafCount, detail.leafCount) }}</strong> episodes</span>
                            <span v-else>Watched <strong :class="detail.watched ? 'rating-high' : 'rating-low'">{{ detail.watched ? 'Yes' : 'No' }}</strong>
                                <button type="button" class="mark-watched" :disabled="marking" :title="'Changes it in Plex for ' + profileName" @click="setWatched(!detail.watched)">{{ detail.watched ? 'Mark unwatched' : 'Mark watched' }}</button>
                                <span v-if="markError" class="play-note failed" role="status">{{ markError }}</span></span>
                            <a v-if="imdbUrl" :href="imdbUrl" target="mediadata-imdb" referrerpolicy="no-referrer" class="detail-external">IMDb &#8599;</a>
                        </p>
                        <play-control v-if="!isShow" :item-id="detail.id"></play-control>
                        <p v-if="detail.summary" class="detail-summary">{{ detail.summary }}</p>
                        <div v-if="crew.length && !isShow" class="detail-crew">
                            <div v-for="group in crew" :key="group.kind" class="detail-people">
                                <h3>{{ group.title }}</h3>
                                <div class="detail-people-list">
                                    <a v-for="credit in group.credits" :key="credit.personId" class="detail-person" :href="href('person', credit.personId)" @click.prevent="pinPopup($event, creditPopup(credit))"
                                        @mouseenter="showPopup($event, creditPopup(credit))" @mouseleave="hidePopup">
                                        <img v-if="credit.hasThumb" class="detail-person-photo" :src="photoUrl(credit, 160)" alt="" @error="hideBrokenImage">
                                        <span v-else class="detail-person-photo placeholder" aria-hidden="true"></span>
                                        <span class="detail-person-name">{{ credit.name }}</span>
                                    </a>
                                </div>
                            </div>
                        </div>
                    </div>
                </div>
                <!-- shows: episode directors and writers, side by side, as tables like the cast -->
                <div v-if="isShow && crew.length" class="detail-crew-tables">
                    <section v-for="group in crew" :key="group.kind" class="detail-crew-table">
                        <h3 class="detail-section-title">{{ group.title }} <span class="detail-count">({{ group.credits.length.toLocaleString() }})</span></h3>
                        <div class="table-container detail-scroll">
                            <credit-table :credits="group.credits" :name-header="group.header" :show-episodes="group.credits.some(credit => credit.episodeCount !== null)"></credit-table>
                        </div>
                    </section>
                </div>
                <h3 class="detail-section-title" :class="{ 'detail-section-gap': isShow && crew.length }">Cast <span class="detail-count">({{ cast.length.toLocaleString() }})</span></h3>
                <p v-if="!cast.length" class="note">Plex has no cast for this title.</p>
                <div v-else class="table-container" :class="{ 'detail-scroll': isShow }">
                    <credit-table :credits="cast" show-role :show-episodes="castEpisodeCounts"></credit-table>
                </div>
                <template v-if="guestCast.length">
                    <h3 class="detail-section-title detail-section-gap">Guest Stars <span class="detail-count">({{ guestCast.length.toLocaleString() }})</span></h3>
                    <div class="table-container detail-scroll">
                        <credit-table :credits="guestCast" show-role show-episodes></credit-table>
                    </div>
                </template>
                <template v-if="detail.episodes">
                    <h3 class="detail-section-title detail-section-gap">Episodes <span class="detail-count">({{ detail.episodes.length.toLocaleString() }})</span></h3>
                    <p v-if="!detail.episodes.length" class="note">No episodes synced yet; they arrive with the next sync.</p>
                    <div v-else class="table-container detail-scroll compact">
                        <table class="comparison-table detail-table">
                            <thead>
                                <tr><th>Episode</th><th>Title</th><th>Air Date</th><th class="numeric">Length</th><th>Watched</th></tr>
                            </thead>
                            <tbody>
                                <tr v-for="episode in detail.episodes" :key="episode.id">
                                    <td class="episode-code">{{ episodeCode(episode) }}</td>
                                    <td>{{ episode.title || '' }}</td>
                                    <td class="episode-date">{{ formatAirDate(episode.airDate) }}</td>
                                    <td class="numeric">{{ episode.durationMs ? formatLength(Math.round(episode.durationMs / 60000)) : '–' }}</td>
                                    <td class="rating-cell" :class="episode.watched ? 'rating-high' : 'rating-low'">{{ episode.watched ? 'Yes' : 'No' }}</td>
                                </tr>
                            </tbody>
                        </table>
                    </div>
                </template>
            </template>
        </div>`
});

// Sortable table of the titles a person is credited on. rows: one per title, with roles: [string], one per line.
// For shows there are no critic ratings, and watched counts episodes.
Vue.component('person-credits-table', {
    props: {
        rows: { type: Array, required: true },
        showLibrary: { type: Boolean, default: false },
        shows: { type: Boolean, default: false }
    },
    data: function() {
        return { sortField: 'year', sortDirection: 'desc' };
    },
    computed: {
        sortedRows: function() {
            const field = this.sortField;
            const direction = this.sortDirection === 'asc' ? 1 : -1;
            const value = (row) => {
                switch (field) {
                    case 'title': return row.titleSort;
                    case 'role': return row.roles.join(', ');
                    case 'library': return row.libraryTitle;
                    // Shows sort by the share of episodes watched, then by how many
                    case 'watched': return this.shows ? (row.leafCount ? (row.viewedLeafCount || 0) / row.leafCount : 0) + (row.viewedLeafCount || 0) / 1e9 : (row.watched ? 1 : 0);
                    default: return row[field];
                }
            };
            return [...this.rows].sort((a, b) => {
                const aVal = value(a);
                const bVal = value(b);
                // Missing values always sort last; ties fall back to title
                if (aVal === null && bVal === null) return a.titleSort.localeCompare(b.titleSort);
                if (aVal === null) return 1;
                if (bVal === null) return -1;
                const order = typeof aVal === 'string'
                    ? aVal.localeCompare(bVal, undefined, { numeric: true, sensitivity: 'base' })
                    : aVal - bVal;
                return order * direction || a.titleSort.localeCompare(b.titleSort);
            });
        }
    },
    methods: {
        sortBy: function(field) {
            if (this.sortField === field) {
                this.sortDirection = this.sortDirection === 'asc' ? 'desc' : 'asc';
            } else {
                this.sortField = field;
                // Text reads naturally A-Z; years, ratings and watched are most useful highest-first
                this.sortDirection = ['title', 'role', 'library'].includes(field) ? 'asc' : 'desc';
            }
        },
        sortClass: function(field) {
            if (this.sortField !== field) return '';
            return this.sortDirection === 'asc' ? 'sort-asc' : 'sort-desc';
        },
        posterUrl: function(row, width) {
            return row.hasThumb ? posterImageUrl(row.itemId, row.imageVersion, width) : null;
        },
        // A credited title: its poster, title and year, and this person's roles on it
        titlePopup: function(row) {
            return { kind: 'item', id: row.itemId, image: this.posterUrl(row, 320), lines: [titleWithYear(row.title, row.year)].concat(row.roles) };
        },
        href: detailHref,
        hideBrokenImage,
        showPopup,
        hidePopup,
        pinPopup,
        formatRating,
        ratingClass,
        episodesWatchedClass,
        formatEpisodesWatched
    },
    template: `
        <div class="table-container">
            <table class="comparison-table detail-table">
                <thead>
                    <tr>
                        <th @click="sortBy('year')" class="sortable" :class="sortClass('year')">Year<span class="sort-arrow"></span></th>
                        <th @click="sortBy('title')" class="sortable" :class="sortClass('title')">Title<span class="sort-arrow"></span></th>
                        <th @click="sortBy('role')" class="sortable" :class="sortClass('role')">Role<span class="sort-arrow"></span></th>
                        <th v-if="showLibrary" @click="sortBy('library')" class="sortable" :class="sortClass('library')">Library<span class="sort-arrow"></span></th>
                        <th @click="sortBy('rating')" class="sortable" :class="sortClass('rating')">Audience<span class="sort-arrow"></span></th>
                        <th v-if="!shows" @click="sortBy('criticRating')" class="sortable" :class="sortClass('criticRating')">Critic<span class="sort-arrow"></span></th>
                        <th @click="sortBy('watched')" class="sortable" :class="sortClass('watched')">Watched<span class="sort-arrow"></span></th>
                    </tr>
                </thead>
                <tbody>
                    <tr v-for="row in sortedRows" :key="row.itemId">
                        <td>{{ row.year || '–' }}</td>
                        <td>
                            <a class="detail-name-link" :href="href('item', row.itemId)" @click.prevent="pinPopup($event, titlePopup(row))"
                                @mouseenter="showPopup($event, titlePopup(row))" @mouseleave="hidePopup">
                                <img v-if="row.hasThumb" class="detail-row-poster" :src="posterUrl(row, 80)" alt="" loading="lazy" @error="hideBrokenImage">
                                <span v-else class="detail-row-poster placeholder" aria-hidden="true"></span>
                                {{ row.title }}
                            </a>
                        </td>
                        <td class="detail-role"><span v-for="role in row.roles" :key="role" class="detail-role-line">{{ role }}</span></td>
                        <td v-if="showLibrary">{{ row.libraryTitle }}</td>
                        <td class="rating-cell" :class="ratingClass(row.rating)">{{ formatRating(row.rating) }}</td>
                        <td v-if="!shows" class="rating-cell" :class="ratingClass(row.criticRating)">{{ formatRating(row.criticRating) }}</td>
                        <td v-if="shows" class="rating-cell" :class="episodesWatchedClass(row.viewedLeafCount, row.leafCount)" title="Episodes watched">{{ formatEpisodesWatched(row.viewedLeafCount, row.leafCount) }}</td>
                        <td v-else class="rating-cell" :class="row.watched ? 'rating-high' : 'rating-low'">{{ row.watched ? 'Yes' : 'No' }}</td>
                    </tr>
                </tbody>
            </table>
        </div>`
});

// Credit sections on a person page, by library type
const personCreditSections = [
    { type: 'movie', title: 'Movies' },
    { type: 'show', title: 'TV Shows' }
];

Vue.component('person-detail', {
    mixins: [detailLoader(id => `/api/people/${id}`)],
    props: { id: { type: Number, required: true } },
    computed: {
        // One row per title, with every way this person is credited on it: director, then writer, then actor
        titles: function() {
            if (!this.detail) return [];
            const rows = new Map();
            for (const credit of this.detail.credits) {
                let row = rows.get(credit.itemId);
                if (!row) {
                    row = { ...credit, credits: [] };
                    rows.set(credit.itemId, row);
                }
                row.credits.push(credit);
            }
            const rank = (kind) => (creditKindOrder.includes(kind) ? creditKindOrder.indexOf(kind) : creditKindOrder.length);
            return [...rows.values()].map(({ credits, ...row }) => ({
                ...row,
                roles: credits
                    .sort((a, b) => rank(a.kind) - rank(b.kind))
                    .map(credit => {
                        const label = creditKindLabels[credit.kind] || credit.kind;
                        const role = credit.kind === 'actor' && credit.character ? `${label} (${credit.character})` : label;
                        return credit.episodeCount ? `${role} · ${pluralize(credit.episodeCount, 'episode')}` : role;
                    })
            }));
        },
        // Sections with at least one title; any library type without its own section is listed last
        sections: function() {
            const known = personCreditSections.map(section => section.type);
            return personCreditSections
                .map(section => ({ ...section, rows: this.titles.filter(row => row.libraryType === section.type) }))
                .concat([{ type: 'other', title: 'Other', rows: this.titles.filter(row => !known.includes(row.libraryType)) }])
                .filter(section => section.rows.length)
                .map(section => ({ ...section, showLibrary: new Set(section.rows.map(row => row.libraryId)).size > 1 }));
        },
        summary: function() {
            const counts = {};
            for (const credit of this.detail ? this.detail.credits : []) counts[credit.kind] = (counts[credit.kind] || 0) + 1;
            const parts = ['actor', 'director', 'writer'].filter(kind => counts[kind])
                .map(kind => `${counts[kind]} as ${creditKindLabels[kind].toLowerCase()}`);
            const watched = this.titles.filter(row => row.watched).length;
            return `${this.titles.length.toLocaleString()} title${this.titles.length === 1 ? '' : 's'} (${parts.join(', ')}) · ${watched.toLocaleString()} watched`;
        },
        photoUrl: function() {
            return this.detail && this.detail.hasThumb ? personImageUrl(this.detail.id, this.detail.imageVersion, 320) : null;
        }
    },
    watch: {
        detail: function(person) {
            if (person) this.$emit('title', person.name);
        }
    },
    template: `
        <div class="detail-body">
            <p v-if="loading && !detail" class="note">Loading&hellip;</p>
            <p v-else-if="error" class="detail-error">{{ error }}</p>
            <template v-if="detail">
                <div class="detail-hero">
                    <img v-if="photoUrl" class="detail-poster person" :src="photoUrl" :alt="detail.name" @error="hideBrokenImage">
                    <div class="detail-heading">
                        <h2>{{ detail.name }}</h2>
                        <p class="detail-facts">{{ summary }}</p>
                    </div>
                </div>
                <section v-for="section in sections" :key="section.type" class="detail-section">
                    <h3 class="detail-section-title">{{ section.title }} <span class="detail-count">({{ section.rows.length.toLocaleString() }})</span></h3>
                    <person-credits-table :key="detail.id" :rows="section.rows" :show-library="section.showLibrary" :shows="section.type === 'show'"></person-credits-table>
                </section>
            </template>
        </div>`
});
