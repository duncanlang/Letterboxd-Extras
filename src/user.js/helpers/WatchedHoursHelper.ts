// Letterboxd has no public API, so the hours watched are calculated from its pages:
// the member's film list gives the films, and each film page gives a runtime.

const LETTERBOXD_URL = 'https://letterboxd.com';

// Both keys live in storage.local, beside (not inside) the extension's own 'options'
const PROFILE_KEY_PREFIX = 'hours-watched-profile:';
const RUNTIMES_KEY = 'hours-watched-runtimes';

// Limits on how hard Letterboxd is hit. Lower these if it starts answering with HTTP 429
const CONCURRENT_REQUESTS = 6;
const FILM_DELAY_MS = 250;
const LIST_DELAY_MS = 400;
const MAX_LIST_PAGES = 200;

const FILMS_PER_SAVE = 25;

/** Film slug -> runtime in minutes, shared by every profile. */
type Runtimes = Record<string, number>;

export interface WatchedHoursRecord {
	/** Film count shown on the profile when this was calculated */
	totalFilms: number
	totalMinutes: number
	slugs: string[]
	/** False if the calculation was interrupted, in which case totalMinutes is only a partial total */
	complete: boolean
}

export type ProgressCallback = ( phase: 'list' | 'runtimes', done: number, total: number ) => void;

class HttpError extends Error {

	status: number;

	constructor( status: number, url: string ) {

		super( `HTTP ${status} for ${url}` );
		this.status = status;

	}

}

const sleep = ( ms: number ) => new Promise( resolve => setTimeout( resolve, ms ) );

const sumMinutes = ( slugs: string[], runtimes: Runtimes ) => slugs.reduce( ( total, slug ) => total + ( runtimes[ slug ] ?? 0 ), 0 );

export class WatchedHoursHelper {

	/** The saved result for a member, or null if their hours were never calculated. */
	async getRecord( username: string ): Promise<WatchedHoursRecord | null> {

		const record = await this._read<WatchedHoursRecord>( this._profileKey( username ) );
		if ( record === null || record.complete ) return record;

		// An interrupted calculation only saved its film list, so total up the runtimes it got to
		return { ...record, totalMinutes: sumMinutes( record.slugs, await this._getRuntimes() ) };

	}

	/**
	 * Calculates and saves a member's total, doing as little as possible: nothing if the film count
	 * hasn't changed, only the new films if it grew, and the full list otherwise.
	 * Rejects if it couldn't finish. Calling it again continues with the runtimes already saved.
	 */
	async calculate( username: string, filmCount: number, onProgress: ProgressCallback ): Promise<WatchedHoursRecord> {

		const saved = await this.getRecord( username );

		if ( saved !== null && saved.complete ) {

			if ( saved.totalFilms === filmCount ) return saved;

			if ( saved.totalFilms < filmCount ) {

				const updated = await this._calculateNewFilms( username, saved, filmCount, onProgress );
				if ( updated !== null ) return updated;

			}

		}

		return this._calculateAllFilms( username, filmCount, onProgress );

	}

	async _calculateAllFilms( username: string, filmCount: number, onProgress: ProgressCallback ): Promise<WatchedHoursRecord> {

		const slugs = new Set<string>();

		let lastPage = 1;
		for ( let page = 1; page <= lastPage; page ++ ) {

			if ( page > 1 ) await sleep( LIST_DELAY_MS );

			const html = await this._fetchPage( `/${username}/films/page/${page}/` );
			if ( page === 1 ) lastPage = Math.min( this.parseLastPage( html ), MAX_LIST_PAGES );

			this.parseFilmSlugs( html ).forEach( slug => slugs.add( slug ) );
			onProgress( 'list', page, lastPage );

		}

		if ( slugs.size === 0 && filmCount > 0 ) throw new Error( `No films found for ${username}` );

		const record: WatchedHoursRecord = { totalFilms: filmCount, totalMinutes: 0, slugs: [ ...slugs ], complete: false };

		// Saved as incomplete first, so leaving the page halfway leaves something to continue from
		await this._write( this._profileKey( username ), record );

		const runtimes = await this._collectRuntimes( record.slugs, onProgress );
		record.totalMinutes = sumMinutes( record.slugs, runtimes );
		record.complete = true;
		await this._write( this._profileKey( username ), record );

		return record;

	}

	/**
	 * Adds the films logged since the last calculation. Returns null when those can't explain the new
	 * film count (e.g. films were also removed), meaning the full list is needed.
	 */
	async _calculateNewFilms( username: string, saved: WatchedHoursRecord, filmCount: number, onProgress: ProgressCallback ): Promise<WatchedHoursRecord | null> {

		const expected = filmCount - saved.totalFilms;
		const known = new Set( saved.slugs );
		const newSlugs = new Set<string>();

		// Sorted by when they were added, so the new films come before any known one
		let reachedKnown = false;
		for ( let page = 1; page <= MAX_LIST_PAGES && ! reachedKnown && newSlugs.size <= expected; page ++ ) {

			if ( page > 1 ) await sleep( LIST_DELAY_MS );

			const slugs = this.parseFilmSlugs( await this._fetchPage( `/${username}/films/by/date/page/${page}/` ) );
			if ( slugs.length === 0 ) break;

			for ( const slug of slugs ) {

				reachedKnown = known.has( slug );
				if ( reachedKnown ) break;
				newSlugs.add( slug );

			}

			onProgress( 'list', page, page );

		}

		if ( ! reachedKnown || newSlugs.size !== expected ) return null;

		const added = [ ...newSlugs ];
		const runtimes = await this._collectRuntimes( added, onProgress );
		const record: WatchedHoursRecord = {
			totalFilms: filmCount,
			totalMinutes: saved.totalMinutes + sumMinutes( added, runtimes ),
			slugs: [ ...added, ...saved.slugs ],
			complete: true
		};
		await this._write( this._profileKey( username ), record );

		return record;

	}

	/** Fetches the runtimes that aren't saved yet. Rejects if any is still missing at the end. */
	async _collectRuntimes( slugs: string[], onProgress: ProgressCallback ): Promise<Runtimes> {

		const runtimes = await this._getRuntimes();
		const missing = slugs.filter( slug => runtimes[ slug ] === undefined );
		if ( missing.length === 0 ) return runtimes;

		let next = 0;
		let done = 0;
		let failed = 0;
		let blocked = false;

		const worker = async () => {

			while ( ! blocked && next < missing.length ) {

				const slug = missing[ next ++ ];
				await sleep( FILM_DELAY_MS );
				if ( blocked ) return;

				try {

					runtimes[ slug ] = this.parseRuntime( await this._fetchPage( `/film/${slug}/` ) );

				} catch ( error ) {

					const status = error instanceof HttpError ? error.status : 0;

					if ( status === 404 ) {

						// The film is gone, so there is no runtime to wait for
						runtimes[ slug ] = 0;

					} else {

						failed ++;
						// Letterboxd is turning us away: stop instead of insisting
						if ( status === 403 || status === 429 ) blocked = true;

					}

				}

				onProgress( 'runtimes', ++ done, missing.length );
				if ( done % FILMS_PER_SAVE === 0 ) await this._write( RUNTIMES_KEY, runtimes );

			}

		};

		onProgress( 'runtimes', 0, missing.length );
		await Promise.all( Array.from( { length: CONCURRENT_REQUESTS }, worker ) );
		await this._write( RUNTIMES_KEY, runtimes );

		if ( failed > 0 ) throw new Error( `Unable to load ${failed} film page(s)` );

		return runtimes;

	}

	/** The films on a page of a member's film list, in order. */
	parseFilmSlugs( html: string ): string[] {

		const page = this._parseHTML( html );

		for ( const attribute of [ 'data-item-slug', 'data-film-slug' ] ) {

			const posters = [ ...page.querySelectorAll( `[${attribute}]` ) ];
			if ( posters.length > 0 ) return [ ...new Set( posters.map( poster => poster.getAttribute( attribute )! ) ) ];

		}

		return [];

	}

	/** The number of the last page of a member's film list. */
	parseLastPage( html: string ): number {

		const pages = [ ...html.matchAll( /\/films\/page\/(\d+)\//g ) ].map( match => parseInt( match[ 1 ], 10 ) );
		return Math.max( 1, ...pages );

	}

	/** A film's runtime in minutes, or 0 if Letterboxd doesn't have one. */
	parseRuntime( html: string ): number {

		// Only the footer is read, as reviews on the same page can mention minutes too
		const footer = this._parseHTML( html ).querySelector( 'p.text-footer' );
		const match = footer?.textContent?.match( /(\d[\d,]*)\s*mins?\b/ );
		return match ? parseInt( match[ 1 ].replace( /,/g, '' ), 10 ) : 0;

	}

	_parseHTML( html: string ): Document {

		return new DOMParser().parseFromString( html, 'text/html' );

	}

	async _fetchPage( path: string ): Promise<string> {

		// Use full letterboxd url in fetch instead of relative path, as firefox is weird and inconsistent
		const url = LETTERBOXD_URL + path;
		const response = await fetch( url, { credentials: 'same-origin' } );
		if ( ! response.ok ) throw new HttpError( response.status, url );
		return response.text();

	}

	_profileKey( username: string ): string {

		return PROFILE_KEY_PREFIX + username.toLowerCase();

	}

	async _getRuntimes(): Promise<Runtimes> {

		return await this._read<Runtimes>( RUNTIMES_KEY ) ?? {};

	}

	async _read<T>( key: string ): Promise<T | null> {

		const data = await browser.storage.local.get( key ) as Record<string, T>;
		return data[ key ] ?? null;

	}

	async _write( key: string, value: unknown ): Promise<void> {

		await browser.storage.local.set( { [ key ]: value } );

	}

}
