import Anthropic from '@anthropic-ai/sdk';
import { betaZodOutputFormat } from '@anthropic-ai/sdk/helpers/beta/zod';
import type { FastifyBaseLogger } from 'fastify';
import { z } from 'zod';
import { maxResults, type Candidate, type FinderModel, type LibraryVocabulary, type MovieFilters, type Ranking } from './finder.js';

const filtersSchema = z.object({
    genres: z.array(z.string()),
    excludedGenres: z.array(z.string()),
    yearMin: z.number().nullable(),
    yearMax: z.number().nullable(),
    minMinutes: z.number().nullable(),
    maxMinutes: z.number().nullable(),
    watched: z.enum(['watched', 'unwatched', 'any']),
    viewers: z.array(z.string()),
    contentRatings: z.array(z.string()),
    actors: z.array(z.string()),
    directors: z.array(z.string()),
    includeShorts: z.boolean()
});

const rankingSchema = z.object({
    results: z.array(z.object({ id: z.number(), reason: z.string() })),
    note: z.string().nullable()
});

const interpretSystem = `You turn a household member's description of a movie they feel like watching into filters over their own movie library. A second step ranks the movies that pass, with the full request in hand, so your job is only to remove movies that plainly cannot fit.

Set a filter only when the request states it. Anything about mood, tone, quality, plot or how intense the content is belongs to the ranking step: leave it out of the filters. A filter that is too tight hides good answers and nothing downstream can bring them back, so when in doubt leave a field empty or null.

- genres: movies must have at least one of these. Use the library's own genre names, listed in the message. Include neighbouring genres when the request is loose ("something funny" covers Comedy; "scary" covers Horror and Thriller).
- excludedGenres: only when the request rules a genre out ("no horror", "not animated").
- yearMin, yearMax: release years. Give vague ranges generous bounds: "recent" is roughly the last ten years, "older" or "classic" is roughly before 1990, "90s" is 1990 to 1999.
- minMinutes, maxMinutes: running time. "Under two hours" is maxMinutes 120; "short" or "quick" is about 100; "long" or "epic" is minMinutes of about 150.
- watched: "unwatched" when they want something they haven't seen, "watched" for a rewatch, otherwise "any".
- viewers: whose viewing history "watched" is about. The message lists the household's profiles and says who is asking. Leave it empty when the request names nobody ("something I haven't seen", "we haven't seen this"): the history of the person asking is used. List profiles, spelled exactly as in the message, when the request names them ("something Sam and Alex haven't seen", where "me" or "I" beside a name is the person asking) or plainly means the whole household ("none of us has seen", "new to everyone": list every profile). With "unwatched" a movie passes only if none of them has seen it; with "watched", only if all of them have. A name that is not a profile is not a viewer.
- contentRatings: only when the request is about suitability for an audience ("for the kids", "family movie night", "nothing R-rated"). Use the library's own ratings, listed in the message, and include every rating that is acceptable. Wanting less violence or no sex scenes in a film for adults is not a rating filter.
- actors: people who must appear, spelled the way they are normally credited. directors likewise; a movie by any one of them passes.
- includeShorts: true only when they ask for a short film or a running time under 40 minutes.`;

const rankSystem = `You recommend movies from a household's own library. The message gives what someone asked for and the movies in the library that passed their stated filters, one per line.

Pick the movies that best fit the request, best first, at most ${maxResults}. Use what you know about each film beyond the line shown: its tone, pacing, reputation, and how much violence, frightening content, sex, nudity and strong language it has. The age rating is a rough guide only, so when the request is about content, judge the film itself. Treat stated limits on content as firm: leave out a film you know crosses them, and leave out a film you don't know well enough to vouch for.

Weigh the ratings shown when the request doesn't say otherwise, but fit matters more than score. Return fewer than ${maxResults}, or none, when few movies truly fit; a short list of good matches beats padding.

For each pick, give its id exactly as shown and a reason of one sentence, about fifteen words, written to the person asking: say what makes this film fit what they described, and mention a caveat when there is one (for example a single intense scene). Don't restate the title or year.

Use the note for one short sentence when something about the whole list needs saying, such as a part of the request the library couldn't satisfy. Otherwise make it null.`;

const describeFilters = (filters: MovieFilters): string => {
    const parts: string[] = [];
    if (filters.genres.length) parts.push(`genre is one of ${filters.genres.join(', ')}`);
    if (filters.excludedGenres.length) parts.push(`genre is none of ${filters.excludedGenres.join(', ')}`);
    if (filters.yearMin !== null) parts.push(`released ${filters.yearMin} or later`);
    if (filters.yearMax !== null) parts.push(`released ${filters.yearMax} or earlier`);
    if (filters.minMinutes !== null) parts.push(`at least ${filters.minMinutes} minutes`);
    if (filters.maxMinutes !== null) parts.push(`at most ${filters.maxMinutes} minutes`);
    if (filters.watched !== 'any') {
        const viewers = filters.viewers.join(' and ');
        parts.push(viewers ? `${filters.watched} by ${filters.viewers.length > 1 && filters.watched === 'watched' ? 'all of ' : ''}${viewers}` : filters.watched);
    }
    if (filters.contentRatings.length) parts.push(`rated ${filters.contentRatings.join(' or ')}`);
    if (filters.actors.length) parts.push(`with ${filters.actors.join(' and ')}`);
    if (filters.directors.length) parts.push(`directed by ${filters.directors.join(' or ')}`);
    return parts.length ? parts.join('; ') : 'none';
};

const candidateLine = (movie: Candidate): string => [
    movie.id,
    `${movie.title}${movie.year ? ` (${movie.year})` : ''}`,
    movie.genres.join(', ') || 'no genre listed',
    movie.minutes ? `${movie.minutes} min` : 'length unknown',
    movie.contentRating || 'unrated',
    `audience ${movie.rating ?? '-'}/10, critics ${movie.criticRating ?? '-'}/10`,
    movie.watchedBy ? (movie.watchedBy.length ? `watched by ${movie.watchedBy.join(', ')}` : 'unwatched') : (movie.watched ? 'watched' : 'unwatched'),
    movie.directors.length ? `dir. ${movie.directors.join(', ')}` : 'director unknown',
    movie.actors.length ? `with ${movie.actors.join(', ')}` : 'cast unknown',
    ...(movie.summary ? [movie.summary] : [])
].join(' | ');

// Models that can hand a declined request to another model on the server
const fallbackModels = new Set(['claude-opus-5-5', 'claude-opus-5', 'claude-fable-5-2', 'claude-fable-5-1', 'claude-sonnet-5-5']);

// The finder's two steps as Claude API calls with structured output
export class ClaudeFinderModel implements FinderModel {
    constructor(
        private readonly client: Anthropic,
        private readonly model: string,
        private readonly log: FastifyBaseLogger
    ) {}

    async interpret(request: string, vocabulary: LibraryVocabulary): Promise<MovieFilters> {
        const message = await this.client.beta.messages.parse({
            ...this.modelParams(),
            max_tokens: 4000,
            system: interpretSystem,
            output_config: { effort: 'low', format: betaZodOutputFormat(filtersSchema) },
            messages: [{
                role: 'user',
                content: `Today is ${vocabulary.today}.\nProfiles in this household: ${vocabulary.profiles.join(', ')}\nThe person asking: ${vocabulary.asking}\n`
                    + `Genres in this library: ${vocabulary.genres.join(', ') || 'none listed'}\n`
                    + `Content ratings in this library: ${vocabulary.contentRatings.join(', ') || 'none listed'}\n\nThe request:\n${request}`
            }]
        });
        return this.output(message, 'interpret');
    }

    async rank(request: string, filters: MovieFilters, candidates: Candidate[]): Promise<Ranking> {
        // Streamed because a large library makes a long prompt, and a long wait for the first byte can time out
        const message = await this.client.beta.messages.stream({
            ...this.modelParams(),
            max_tokens: 16000,
            system: rankSystem,
            output_config: { effort: 'medium', format: betaZodOutputFormat(rankingSchema) },
            messages: [{
                role: 'user',
                content: `Today is ${new Date().toISOString().slice(0, 10)}.\n\nThe request:\n${request}\n\nFilters already applied: ${describeFilters(filters)}\n\n`
                    + `The ${candidates.length} movies that passed, as: id | title (year) | genres | length | age rating | ratings | watched | director | top-billed cast${candidates[0]?.summary !== null ? ' | plot summary' : ''}\n\n`
                    + candidates.map(candidateLine).join('\n')
            }]
        }).finalMessage();
        return this.output(message, 'rank');
    }

    private modelParams() {
        return fallbackModels.has(this.model)
            ? { model: this.model, betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' as const }
            : { model: this.model };
    }

    private output<T>(message: { stop_reason: string | null; parsed_output?: T | null; usage: { input_tokens: number; output_tokens: number } }, step: string): T {
        this.log.info({ step, model: this.model, inputTokens: message.usage.input_tokens, outputTokens: message.usage.output_tokens }, 'Claude API call');
        if (message.stop_reason === 'refusal') throw new Error(`Claude declined the ${step} request`);
        if (message.stop_reason === 'max_tokens') throw new Error(`Claude's ${step} answer was cut off`);
        if (!message.parsed_output) throw new Error(`Claude's ${step} answer could not be read`);
        return message.parsed_output;
    }
}

// What to tell the browser about a failed Claude API call; details go to the server log
export const describeClaudeError = (error: unknown): string => {
    if (error instanceof Anthropic.AuthenticationError) return 'The Claude API key was rejected. Check ANTHROPIC_API_KEY.';
    if (error instanceof Anthropic.PermissionDeniedError) return 'The Claude API key is not allowed to use this model.';
    if (error instanceof Anthropic.RateLimitError) return 'The Claude API is rate limiting requests. Try again in a minute.';
    if (error instanceof Anthropic.BadRequestError) return 'The Claude API rejected the request; the server log has the reason (often no credits left on the account).';
    if (error instanceof Anthropic.APIConnectionError) return 'Could not reach the Claude API.';
    if (error instanceof Anthropic.APIError) return 'The Claude API returned an error. Try again shortly.';
    return 'The search failed. Try rewording it.';
};
