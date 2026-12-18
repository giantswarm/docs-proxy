// Search gateway for /searchapi.
//
// sitesearch (OpenSearch) runs without authentication and also holds the
// confidential intranet index. Any caller-supplied query body can read other
// indices (terms lookup, more_like_this), so callers never send one: they pass
// a few validated parameters, this handler builds the query, and only the
// fields search results need are returned.
//
// GET /searchapi/?q=<text>[&type=<type>][&breadcrumb=<segment>...]
//                [&from=<n>][&size=<n>][&match=any|all]
//
// The answer carries the hits, and a "suggestion" string when the suggester
// has a better spelling than the one typed. See correction().

const MAX_QUERY_LENGTH = 200;
const MAX_BREADCRUMBS = 5;
const MAX_BREADCRUMB_LENGTH = 100;
const MAX_FROM = 1000;
const MAX_SIZE = 50;
const DEFAULT_SIZE = 10;

// Highlight markers. These are private-use characters (U+E000 and U+E001)
// that cannot occur in indexed content, so they never collide with Markdown
// bold. String.fromCharCode keeps the source plain ASCII.
const HIGHLIGHT_PRE = String.fromCharCode(0xe000);
const HIGHLIGHT_POST = String.fromCharCode(0xe001);

// The public indices hold only these types. Intranet documents live in their
// own index, which the upstream location never targets.
const TYPES = ['Documentation', 'Handbook', 'Blog'];

const PARAMS = ['q', 'type', 'breadcrumb', 'from', 'size', 'match'];

// simple_query_string operators allowed in q. PREFIX (term*), FUZZY and
// NEAR/SLOP expand into many terms and can make one query expensive.
const QUERY_FLAGS = 'AND|OR|NOT|PHRASE|PRECEDENCE|WHITESPACE|ESCAPE';

function fail(r, status, message) {
    r.headersOut['Content-Type'] = 'application/json';
    r.return(status, JSON.stringify({ error: message }));
}

// Returns the single value of a parameter, or an error string.
function single(value, name) {
    if (Array.isArray(value)) {
        return { error: name + ' may be given only once' };
    }
    return { value: value };
}

function integer(raw, name, min, max, fallback) {
    if (raw === undefined) {
        return { value: fallback };
    }
    const s = single(raw, name);
    if (s.error) {
        return s;
    }
    if (!/^[0-9]{1,4}$/.test(s.value)) {
        return { error: name + ' must be a whole number' };
    }
    const n = Number(s.value);
    if (n < min || n > max) {
        return { error: name + ' must be between ' + min + ' and ' + max };
    }
    return { value: n };
}

// Validates the request and returns the search parameters, or an error.
function parse(r) {
    if (r.method !== 'GET' && r.method !== 'HEAD') {
        return { status: 405, error: 'only GET is supported' };
    }
    const length = r.headersIn['Content-Length'];
    if ((length && length !== '0') || r.headersIn['Transfer-Encoding']) {
        return { status: 400, error: 'a request body is not accepted' };
    }

    const args = r.args;
    for (const key in args) {
        if (PARAMS.indexOf(key) === -1) {
            return { status: 400, error: 'unknown parameter: ' + key };
        }
    }

    const q = single(args.q, 'q');
    if (q.error) {
        return { status: 400, error: q.error };
    }
    const text = (q.value || '').trim();
    if (text.length === 0) {
        return { status: 400, error: 'q is required' };
    }
    if (text.length > MAX_QUERY_LENGTH) {
        return { status: 400, error: 'q is longer than ' + MAX_QUERY_LENGTH + ' characters' };
    }

    let type = '';
    if (args.type !== undefined) {
        const t = single(args.type, 'type');
        if (t.error) {
            return { status: 400, error: t.error };
        }
        if (TYPES.indexOf(t.value) === -1) {
            return { status: 400, error: 'type must be one of ' + TYPES.join(', ') };
        }
        type = t.value;
    }

    let breadcrumbs = [];
    if (args.breadcrumb !== undefined) {
        breadcrumbs = Array.isArray(args.breadcrumb) ? args.breadcrumb : [args.breadcrumb];
        if (breadcrumbs.length > MAX_BREADCRUMBS) {
            return { status: 400, error: 'at most ' + MAX_BREADCRUMBS + ' breadcrumb segments' };
        }
        for (let i = 0; i < breadcrumbs.length; i++) {
            const b = breadcrumbs[i];
            if (b.length === 0 || b.length > MAX_BREADCRUMB_LENGTH) {
                return { status: 400, error: 'each breadcrumb must be 1 to ' + MAX_BREADCRUMB_LENGTH + ' characters' };
            }
        }
    }

    const from = integer(args.from, 'from', 0, MAX_FROM, 0);
    if (from.error) {
        return { status: 400, error: from.error };
    }
    const size = integer(args.size, 'size', 1, MAX_SIZE, DEFAULT_SIZE);
    if (size.error) {
        return { status: 400, error: size.error };
    }

    let matchAll = false;
    if (args.match !== undefined) {
        const m = single(args.match, 'match');
        if (m.error) {
            return { status: 400, error: m.error };
        }
        if (m.value !== 'any' && m.value !== 'all') {
            return { status: 400, error: 'match must be any or all' };
        }
        matchAll = m.value === 'all';
    }

    return {
        params: {
            text: text,
            type: type,
            breadcrumbs: breadcrumbs,
            from: from.value,
            size: size.value,
            matchAll: matchAll,
        },
    };
}

// Builds the OpenSearch query. Caller input only ever lands in string values,
// never in keys or structure.
function buildQuery(p) {
    // description and user_questions are hand-written front matter that say
    // what a page answers, often in the words people search with, so they
    // weigh more than the body. user_questions are shaped like queries and
    // weigh more than the description. Both stay below the title.
    const fields = ['title^5', 'title.prefix^2', 'user_questions^3', 'description^2', 'body', 'body.prefix', 'text'];
    // An index built without an explicit mapping for a front matter field
    // maps it dynamically, as a date or number if the first value looks like
    // one. lenient skips such a field instead of failing the whole index.
    const inner = p.matchAll
        ? {
            simple_query_string: {
                query: p.text,
                fields: fields,
                default_operator: 'AND',
                flags: QUERY_FLAGS,
                lenient: true,
            },
        }
        : {
            multi_match: {
                query: p.text,
                fields: fields,
                type: 'best_fields',
                operator: 'or',
                minimum_should_match: '30%',
                tie_breaker: 0.3,
                lenient: true,
            },
        };

    const scored = {
        function_score: {
            query: inner,
            functions: [
                { filter: { term: { type: 'Blog' } }, weight: 0.01 },
                { filter: { term: { breadcrumb: 'changes' } }, weight: 0.0001 },
            ],
        },
    };

    const filters = [];
    if (p.type) {
        filters.push({ term: { type: p.type } });
    }
    for (let i = 0; i < p.breadcrumbs.length; i++) {
        const field = 'breadcrumb_' + (i + 1);
        const clause = { term: {} };
        clause.term[field] = p.breadcrumbs[i];
        filters.push(clause);
    }

    return {
        from: p.from,
        size: p.size,
        timeout: '5s',
        track_total_hits: 10000,
        sort: ['_score'],
        _source: { includes: ['title', 'description', 'url', 'type', 'breadcrumb'] },
        query: filters.length > 0 ? { bool: { must: [scored], filter: filters } } : scored,
        highlight: {
            pre_tags: [HIGHLIGHT_PRE],
            post_tags: [HIGHLIGHT_POST],
            fields: {
                body: { type: 'unified', number_of_fragments: 1, no_match_size: 200, fragment_size: 150 },
                title: { type: 'unified', number_of_fragments: 1 },
            },
        },
        // What to offer a reader who misspelled a word, since matching
        // cannot: "app migratoin" keeps no correctly spelled term for
        // minimum_should_match to carry, so it finds the pages that mention
        // "app" rather than the one it was after. The reverse generator
        // catches an error in a word's first letters; the forward one cannot.
        //
        // Riding on the search request costs no extra round trip, but a
        // suggester that errors takes the search down with it, so every index
        // this route targets must carry both subfields.
        suggest: {
            text: p.text,
            correction: {
                phrase: {
                    field: 'text.trigram',
                    size: 1,
                    gram_size: 3,
                    // A correction has to beat what the reader typed by
                    // this much. The default of 1.0 returns anything that
                    // scores even slightly better.
                    confidence: 2.0,
                    direct_generator: [
                        {
                            field: 'text.trigram',
                            suggest_mode: 'always',
                            // Only a word this rare is treated as a typo. The
                            // default of 0.01 means any term on under 1% of
                            // pages, which is most real vocabulary: it is why
                            // "egress" was offered "ingress". A word shorter than
                            // min_word_length is left alone: the prefix subfields
                            // already serve a fragment, so a short input is more
                            // likely an abbreviation than a typo ("karp").
                            max_term_freq: 2,
                            min_word_length: 5,
                        },
                        {
                            field: 'text.reverse',
                            suggest_mode: 'always',
                            max_term_freq: 2,
                            min_word_length: 5,
                            pre_filter: 'reverse',
                            post_filter: 'reverse',
                        },
                    ],
                },
            },
        },
    };
}

function stringOrEmpty(v) {
    return typeof v === 'string' ? v : '';
}

// A reader who types more words than this is describing what they want, not
// naming it, and the suggester is not safe on that. Measured over the 124
// queries in the three sets: it offered "pull password from value into my
// pods" for "pull passwords from Vault into my pods", and "view crds" for
// "video cards". Every such mangling was a long query, and every correction
// worth having was two words or fewer.
const MAX_SUGGEST_TERMS = 3;

function terms(text) {
    return text.split(/\s+/).filter(function (t) { return t !== ''; });
}

// The corrected query to offer the reader, or '' when the suggester has
// nothing worth offering. Shown by the widget, never applied, so a wrong
// correction costs the reader nothing and a correctly spelled query ranks as
// it did.
//
// A suggester ignores the query's filters, so its vocabulary spans every index
// on the route: a Documentation search can be offered a handbook word. All
// three are public and the reader has to accept, so this is accepted rather
// than filtered.
//
// Two rules keep it to corrections a reader would recognise as their own
// typo. The query has to be short, and the correction may differ in one word.
// A suggester asked for a whole phrase will rewrite several rare-but-correct
// words at once, which reads as nonsense rather than as a spelling fix.
function correction(raw, queryText) {
    const entries = raw && raw.suggest && raw.suggest.correction;
    if (!Array.isArray(entries)) {
        return '';
    }
    const typed = String(queryText || '').toLowerCase();
    const typedTerms = terms(typed);
    if (typedTerms.length === 0 || typedTerms.length > MAX_SUGGEST_TERMS) {
        return '';
    }
    for (let i = 0; i < entries.length; i++) {
        const options = entries[i] && entries[i].options;
        if (!Array.isArray(options) || options.length === 0) {
            continue;
        }
        const text = options[0] && options[0].text;
        if (typeof text !== 'string' || text === '') {
            continue;
        }
        const offered = terms(text.toLowerCase());
        if (offered.length !== typedTerms.length) {
            continue;
        }
        let changed = 0;
        for (let j = 0; j < offered.length; j++) {
            if (offered[j] !== typedTerms[j]) {
                changed += 1;
            }
        }
        if (changed === 1) {
            return text;
        }
    }
    return '';
}

// Copies only the fields search results need out of the OpenSearch response.
function shape(raw, queryText) {
    const hits = (raw && raw.hits) || {};
    const total = hits.total && typeof hits.total === 'object' ? hits.total.value : hits.total;
    const out = [];
    const list = Array.isArray(hits.hits) ? hits.hits : [];
    for (let i = 0; i < list.length; i++) {
        const src = list[i]._source || {};
        const hl = list[i].highlight || {};
        const hit = {
            _source: {
                title: stringOrEmpty(src.title),
                description: stringOrEmpty(src.description),
                url: stringOrEmpty(src.url),
                type: stringOrEmpty(src.type),
                breadcrumb: Array.isArray(src.breadcrumb) ? src.breadcrumb.filter((b) => typeof b === 'string') : [],
            },
            highlight: {},
        };
        ['body', 'title'].forEach((f) => {
            if (Array.isArray(hl[f])) {
                hit.highlight[f] = hl[f].filter((s) => typeof s === 'string');
            }
        });
        out.push(hit);
    }
    const result = { hits: { total: { value: typeof total === 'number' ? total : 0 }, hits: out } };
    // Copied out explicitly as a string, the same way the result fields are.
    // Nothing from the raw response reaches the client unfiltered.
    const suggestion = correction(raw, queryText);
    if (suggestion) {
        result.suggestion = suggestion;
    }
    return result;
}

async function handle(r) {
    const parsed = parse(r);
    if (parsed.error) {
        return fail(r, parsed.status, parsed.error);
    }

    let reply;
    try {
        reply = await r.subrequest('/_sitesearch', {
            method: 'POST',
            body: JSON.stringify(buildQuery(parsed.params)),
        });
    } catch (e) {
        r.error('search subrequest failed: ' + e);
        return fail(r, 502, 'search is unavailable');
    }

    if (reply.status !== 200) {
        r.warn('search upstream returned ' + reply.status + ': ' + String(reply.responseText).slice(0, 500));
        return fail(r, 502, 'search is unavailable');
    }

    let raw;
    try {
        raw = JSON.parse(reply.responseText);
    } catch (e) {
        return fail(r, 502, 'search is unavailable');
    }

    let body;
    try {
        body = JSON.stringify(shape(raw, parsed.params.text));
    } catch (e) {
        r.warn('unexpected search upstream response: ' + e);
        return fail(r, 502, 'search is unavailable');
    }

    r.headersOut['Content-Type'] = 'application/json';
    r.headersOut['Cache-Control'] = 'no-store';
    r.return(200, body);
}

export default { handle, parse, buildQuery, shape };
