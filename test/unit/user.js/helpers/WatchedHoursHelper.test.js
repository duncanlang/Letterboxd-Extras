import {afterEach, beforeEach, describe, expect, test, vi} from 'vitest';

import {WatchedHoursHelper} from '../../../../src/user.js/helpers/WatchedHoursHelper';

const listPage = (slugs, lastPage = 1) => `
	<ul class="poster-grid">${slugs.map(slug => `<li><div data-item-slug="${slug}"></div></li>`).join('')}</ul>
	${lastPage > 1 ? `<a href="/someone/films/page/2/">2</a><a href="/someone/films/page/${lastPage}/">${lastPage}</a>` : ''}`;

const filmPage = minutes => `
	<p class="text-link text-footer">${minutes ? `${minutes}&nbsp;mins &nbsp; ` : ''}More at <a href="#">IMDb</a></p>
	<div class="review">I fell asleep after 20 mins</div>`;

/** Stored in storage.local */
let stored;
/** Letterboxd's pages: path -> HTML, or an HTTP status to fail with */
let pages;
/** Paths requested, in order */
let requests;

beforeEach(() => {
	vi.useFakeTimers();
	stored = {};
	pages = {};
	requests = [];

	vi.stubGlobal('browser', {
		storage: {
			local: {
				// Copied, as the real storage never hands out references to what it holds
				get: async key => structuredClone(key in stored ? {[key]: stored[key]} : {}),
				set: async values => Object.assign(stored, structuredClone(values)),
			},
		},
	});
	vi.stubGlobal('fetch', async url => {
		const path = new URL(url).pathname;
		requests.push(path);
		const page = pages[path] ?? 404;
		return typeof page === 'number' ? {ok: false, status: page} : {ok: true, status: 200, text: async () => page};
	});
});

afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

/** Runs a calculation, skipping the delays between requests. */
async function calculate(filmCount, onProgress = () => {}) {
	const result = new WatchedHoursHelper().calculate('someone', filmCount, onProgress)
		.then(record => ({record}), error => ({error}));
	await vi.runAllTimersAsync();
	return result;
}

describe('parsing', () => {
	const helper = new WatchedHoursHelper();

	test('reads the runtime from the footer', () => {
		expect(helper.parseRuntime(filmPage('133'))).toBe(133);
		expect(helper.parseRuntime(filmPage('1,440'))).toBe(1440);
	});

	test('does not take a runtime from a review when the film has none', () => {
		expect(helper.parseRuntime(filmPage(null))).toBe(0);
	});

	test('reads each film once', () => {
		expect(helper.parseFilmSlugs(listPage(['b', 'a', 'b']))).toEqual(['b', 'a']);
	});

	test('reads the last page, or 1 without pagination', () => {
		expect(helper.parseLastPage(listPage(['a'], 12))).toBe(12);
		expect(helper.parseLastPage(listPage(['a']))).toBe(1);
	});
});

describe('calculate', () => {
	beforeEach(() => {
		pages = {
			'/someone/films/page/1/': listPage(['a', 'b'], 2),
			'/someone/films/page/2/': listPage(['c'], 2),
			'/film/a/': filmPage(100),
			'/film/b/': filmPage(90),
			'/film/c/': filmPage(60),
		};
	});

	test('totals every film on every page', async () => {
		const {record} = await calculate(3);
		expect(record).toEqual({totalFilms: 3, totalMinutes: 250, slugs: ['a', 'b', 'c'], complete: true});
		expect(await new WatchedHoursHelper().getRecord('SomeOne')).toEqual(record);
	});

	test('makes no requests when the film count has not changed', async () => {
		await calculate(3);
		requests = [];
		expect((await calculate(3)).record.totalMinutes).toBe(250);
		expect(requests).toEqual([]);
	});

	test('only loads the new films when the film count grew', async () => {
		await calculate(3);
		requests = [];
		pages['/someone/films/by/date/page/1/'] = listPage(['d', 'c', 'b', 'a']);
		pages['/film/d/'] = filmPage(50);

		const {record} = await calculate(4);
		expect(record).toEqual({totalFilms: 4, totalMinutes: 300, slugs: ['d', 'a', 'b', 'c'], complete: true});
		expect(requests).toEqual(['/someone/films/by/date/page/1/', '/film/d/']);
	});

	test('reads the full list again when films were also removed', async () => {
		await calculate(3);
		// a was removed, d and e were added
		pages['/someone/films/by/date/page/1/'] = listPage(['e', 'd', 'c', 'b']);
		pages['/someone/films/page/1/'] = listPage(['b', 'c', 'd', 'e']);
		pages['/film/d/'] = filmPage(50);
		pages['/film/e/'] = filmPage(10);

		expect((await calculate(4)).record.totalMinutes).toBe(210);
	});

	test('keeps a partial total when a film fails to load, and continues from it', async () => {
		pages['/film/c/'] = 500;
		expect((await calculate(3)).error).toBeInstanceOf(Error);
		expect(await new WatchedHoursHelper().getRecord('someone')).toMatchObject({totalMinutes: 190, complete: false});

		requests = [];
		pages['/film/c/'] = filmPage(60);
		expect((await calculate(3)).record).toMatchObject({totalMinutes: 250, complete: true});
		expect(requests.filter(path => path.startsWith('/film/'))).toEqual(['/film/c/']);
	});

	test('counts a film that no longer exists as 0 minutes', async () => {
		pages['/film/c/'] = 404;
		expect((await calculate(3)).record).toMatchObject({totalMinutes: 190, complete: true});
	});

	test('stops requesting films once Letterboxd answers with 429', async () => {
		const slugs = Array.from({length: 60}, (_, i) => `film-${i}`);
		pages['/someone/films/page/1/'] = listPage(slugs);
		slugs.forEach(slug => {
			pages[`/film/${slug}/`] = 429;
		});

		expect((await calculate(60)).error).toBeInstanceOf(Error);
		expect(requests.filter(path => path.startsWith('/film/')).length).toBeLessThanOrEqual(6);
	});

	test('does not save an empty total when the film list cannot be read', async () => {
		pages['/someone/films/page/1/'] = '<html></html>';
		expect((await calculate(3)).error).toBeInstanceOf(Error);
		expect(stored).toEqual({});
	});

	test('reports progress for both phases', async () => {
		const progress = vi.fn();
		await calculate(3, progress);
		expect(progress).toHaveBeenCalledWith('list', 2, 2);
		expect(progress).toHaveBeenLastCalledWith('runtimes', 3, 3);
	});
});
