// "Find a movie": describe what you feel like watching and get a ranked list from the library.
// Loaded after components.js. The panel sits under the title pages, so opening a result and closing it
// again returns to the list, and past results are kept in the browser to bring back later.

const finderHistoryStorageKey = 'mediadata.finderHistory';
const finderHistoryLimit = 10;

const loadFinderHistory = () => {
    try {
        const saved = JSON.parse(storage.get(finderHistoryStorageKey));
        return Array.isArray(saved) ? saved.filter(entry => entry && typeof entry.request === 'string' && Array.isArray(entry.results)) : [];
    } catch (error) {
        return [];
    }
};

const SpeechRecognitionApi = window.SpeechRecognition || window.webkitSpeechRecognition;

// "5 minutes ago", "yesterday"
const formatAgo = (timestamp) => {
    const minutes = Math.round((Date.now() - timestamp) / 60000);
    if (minutes < 1) return 'just now';
    if (minutes < 60) return `${minutes} min ago`;
    const hours = Math.round(minutes / 60);
    if (hours < 24) return `${hours} hour${hours === 1 ? '' : 's'} ago`;
    const days = Math.round(hours / 24);
    return days === 1 ? 'yesterday' : `${days} days ago`;
};

// The filters Claude read from a request, in words
const describeFinderFilters = (filters) => {
    if (!filters) return [];
    const parts = [];
    if (filters.genres.length) parts.push(filters.genres.join(' or '));
    if (filters.excludedGenres.length) parts.push(`no ${filters.excludedGenres.join(', ')}`);
    if (filters.yearMin !== null && filters.yearMax !== null) parts.push(`${filters.yearMin}–${filters.yearMax}`);
    else if (filters.yearMin !== null) parts.push(`${filters.yearMin} or later`);
    else if (filters.yearMax !== null) parts.push(`${filters.yearMax} or earlier`);
    if (filters.minMinutes !== null) parts.push(`at least ${formatMinutes(filters.minMinutes)}`);
    if (filters.maxMinutes !== null) parts.push(`up to ${formatMinutes(filters.maxMinutes)}`);
    if (filters.watched !== 'any') {
        // Searches kept from before requests could name people have no viewers
        const viewers = (filters.viewers || []).join(' and ');
        parts.push(viewers ? `${filters.watched} by ${viewers}` : filters.watched);
    }
    if (filters.contentRatings.length) parts.push(`rated ${filters.contentRatings.join(' or ')}`);
    if (filters.actors.length) parts.push(`with ${filters.actors.join(' and ')}`);
    if (filters.directors.length) parts.push(`directed by ${filters.directors.join(' or ')}`);
    if (filters.includeShorts) parts.push('shorts included');
    return parts;
};

Vue.component('movie-finder', {
    props: {
        open: { type: Boolean, required: true },
        libraryId: { type: Number, default: null },
        // The library's items by id, for titles and posters
        items: { type: Map, required: true }
    },
    data: function() {
        return {
            request: '',
            searching: false,
            error: null,
            // The result on show: { libraryId, request, at, filters, candidateCount, librarySize, results, note }
            current: null,
            history: loadFinderHistory(),
            listening: false,
            canListen: !!SpeechRecognitionApi && window.isSecureContext
        };
    },
    computed: {
        recent: function() {
            return this.history.filter(entry => entry.libraryId === this.libraryId);
        },
        // Results still in the library, numbered as ranked
        rows: function() {
            if (!this.current) return [];
            return this.current.results
                .map(result => ({ ...result, item: this.items.get(result.id) }))
                .filter(row => row.item)
                .map((row, index) => ({ ...row, rank: index + 1 }));
        },
        scope: function() {
            const result = this.current;
            if (!result || !result.librarySize) return '';
            const filters = describeFinderFilters(result.filters);
            const looked = `Chosen from ${result.candidateCount.toLocaleString()} of ${result.librarySize.toLocaleString()} movies`;
            return filters.length ? `${looked}: ${filters.join(' · ')}` : looked;
        }
    },
    watch: {
        open: function(open) {
            if (open) {
                this.$nextTick(() => {
                    if (this.$refs.input && !this.current) this.$refs.input.focus();
                });
            } else {
                this.stopListening();
            }
        },
        libraryId: function() {
            this.current = null;
            this.error = null;
        }
    },
    methods: {
        search: async function() {
            const request = this.request.trim();
            if (request.length < 3 || this.searching || !this.libraryId) return;
            this.stopListening();
            const libraryId = this.libraryId;
            this.searching = true;
            this.error = null;
            try {
                const response = await fetch(`/api/libraries/${libraryId}/find`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ request, ...profileField() })
                });
                const body = await response.json().catch(() => null);
                if (!response.ok) throw new Error((body && body.error) || `The server returned ${response.status}`);
                const entry = { ...body, libraryId, at: Date.now() };
                this.remember(entry);
                if (libraryId === this.libraryId) this.current = entry;
            } catch (error) {
                this.error = error.message;
            } finally {
                this.searching = false;
            }
        },
        // Newest first, one entry per request
        remember: function(entry) {
            this.history = [entry]
                .concat(this.history.filter(other => !(other.libraryId === entry.libraryId && other.request === entry.request)))
                .slice(0, finderHistoryLimit);
            storage.set(finderHistoryStorageKey, JSON.stringify(this.history));
        },
        show: function(entry) {
            this.current = entry;
            this.request = entry.request;
            this.error = null;
        },
        toggleListening: function() {
            if (this.listening) {
                this.stopListening();
                return;
            }
            const recognition = new SpeechRecognitionApi();
            const spoken = this.request.trim();
            recognition.lang = navigator.language || 'en-US';
            recognition.continuous = true;
            recognition.interimResults = true;
            recognition.onresult = (event) => {
                const heard = Array.from(event.results).map(result => result[0].transcript).join(' ').replace(/\s+/g, ' ').trim();
                this.request = [spoken, heard].filter(Boolean).join(' ');
            };
            recognition.onerror = (event) => {
                if (event.error === 'not-allowed' || event.error === 'service-not-allowed') this.error = 'The browser blocked the microphone. Allow it for this site, or type instead.';
                else if (event.error !== 'no-speech' && event.error !== 'aborted') this.error = 'Voice input stopped working. Type your description instead.';
            };
            recognition.onend = () => {
                this.listening = false;
                this.recognition = null;
            };
            this.error = null;
            this.recognition = recognition;
            this.listening = true;
            recognition.start();
        },
        stopListening: function() {
            if (this.recognition) this.recognition.stop();
        },
        posterUrl: function(item, width) {
            return item.hasThumb ? posterImageUrl(item.id, item.imageVersion, width) : null;
        },
        facts: function(item) {
            const facts = [];
            if (item.length) facts.push(formatMinutes(item.length));
            if (item.contentRating) facts.push(item.contentRating);
            if (item.genres.length) facts.push(item.genres.slice(0, 3).join(', '));
            return facts.join(' · ');
        },
        href: function(item) {
            return `#/item/${item.id}`;
        },
        describeFilters: describeFinderFilters,
        formatAgo,
        formatRating,
        ratingClass,
        hideBrokenImage
    },
    template: `
        <div class="finder-overlay" v-show="open" role="dialog" aria-modal="true" aria-label="Find a movie" @click.self="$emit('close')">
            <div class="finder-panel">
                <div class="finder-header">
                    <h2>Find a movie</h2>
                    <button type="button" class="detail-nav-button" title="Close (Esc)" @click="$emit('close')">&times; Close</button>
                </div>
                <form class="finder-form" @submit.prevent="search">
                    <textarea ref="input" v-model="request" rows="3" maxlength="1000" aria-label="Describe the movie you're looking for"
                        placeholder="Describe what you feel like watching. For example: a funny 90s movie under two hours that we haven't seen, nothing too scary."
                        @keydown.enter.exact.prevent="search"></textarea>
                    <div class="finder-actions">
                        <button v-if="canListen" type="button" class="finder-mic" :class="{ listening: listening }" :aria-pressed="listening ? 'true' : 'false'" @click="toggleListening">
                            <span class="finder-mic-dot" aria-hidden="true"></span>{{ listening ? 'Listening… click to stop' : 'Speak' }}
                        </button>
                        <button type="submit" class="play-button" :disabled="searching || request.trim().length < 3">{{ searching ? 'Finding…' : 'Find' }}</button>
                    </div>
                </form>
                <p v-if="searching" class="finder-status" role="status">Asking Claude. This usually takes under a minute&hellip;</p>
                <p v-if="error" class="finder-status failed" role="alert">{{ error }}</p>
                <details v-if="recent.length" class="finder-recent">
                    <summary>Recent results ({{ recent.length }})</summary>
                    <ul>
                        <li v-for="entry in recent" :key="entry.at">
                            <a href="#" :class="{ current: entry === current }" @click.prevent="show(entry)">{{ entry.request }}</a>
                            <span class="finder-recent-meta">{{ entry.results.length }} {{ entry.results.length === 1 ? 'movie' : 'movies' }} &middot; {{ formatAgo(entry.at) }}</span>
                        </li>
                    </ul>
                </details>
                <section v-if="current" class="finder-results" aria-live="polite">
                    <h3>{{ rows.length ? rows.length + (rows.length === 1 ? ' movie' : ' movies') : 'Nothing' }} for &ldquo;{{ current.request }}&rdquo;</h3>
                    <p v-if="scope" class="finder-scope">{{ scope }}</p>
                    <p v-if="current.note" class="finder-note">{{ current.note }}</p>
                    <ol v-if="rows.length">
                        <li v-for="row in rows" :key="row.id">
                            <span class="finder-rank">{{ row.rank }}</span>
                            <a :href="href(row.item)" class="finder-poster" tabindex="-1" aria-hidden="true" @click.prevent="$emit('open-item', row.id)">
                                <img v-if="row.item.hasThumb" :src="posterUrl(row.item, 160)" alt="" loading="lazy" @error="hideBrokenImage">
                            </a>
                            <div class="finder-movie">
                                <a :href="href(row.item)" class="finder-title" @click.prevent="$emit('open-item', row.id)">{{ row.item.title }}<span v-if="row.item.year" class="detail-year"> ({{ row.item.year }})</span></a>
                                <play-button :item-id="row.id"></play-button>
                                <p class="finder-facts">
                                    {{ facts(row.item) }}
                                    <span>&middot; Audience <strong :class="ratingClass(row.item.rating)">{{ formatRating(row.item.rating) }}</strong></span>
                                    <span>&middot; <strong :class="row.item.watched ? 'rating-high' : 'rating-low'">{{ row.item.watched ? 'Watched' : 'Not watched' }}</strong></span>
                                </p>
                                <p class="finder-reason">{{ row.reason }}</p>
                            </div>
                        </li>
                    </ol>
                </section>
            </div>
        </div>`
});
