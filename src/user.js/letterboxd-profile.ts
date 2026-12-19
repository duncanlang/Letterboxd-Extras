import { WatchedHoursHelper, WatchedHoursRecord } from './helpers/WatchedHoursHelper';
import { StorageObject } from './types/types';

/** Adds the total hours watched to the stats on member profiles. */
export class LetterboxdProfile {

	extensionStorage: StorageObject;
	extensionHelpers: any;
	hoursHelper: WatchedHoursHelper;

	username = '';
	filmCount = 0;

	hoursStat: HTMLElement | null = null;
	hoursValue: HTMLElement | null = null;
	hoursControl: HTMLElement | null = null;

	constructor( storage: StorageObject, helpers: any ) {

		this.extensionStorage = storage;
		this.extensionHelpers = helpers;
		this.hoursHelper = new WatchedHoursHelper();

	}

	async init() {

		if ( this.hoursStat !== null || ! this.extensionStorage.syncInitilized ) return;
		if ( this.extensionStorage.get( 'hours-watched-enabled' ) !== true ) return;

		// Only profiles have these stats
		const filmsStat = this.findFilmsStat();
		if ( filmsStat === null ) return;

		this.username = window.location.pathname.split( '/' )[ 1 ];
		this.filmCount = parseInt( filmsStat.querySelector( '.value' )!.textContent!.replace( /\D/g, '' ), 10 ) || 0;
		this.addHoursStat( filmsStat );

		try {

			this.showRecord( await this.hoursHelper.getRecord( this.username ) );

		} catch ( error ) {

			console.error( 'Letterboxd Extras | Unable to read the saved hours watched', error );
			this.showRecord( null );

		}

	}

	findFilmsStat(): HTMLElement | null {

		const stats = [ ...document.querySelectorAll<HTMLElement>( '.profile-statistic' ) ];
		return stats.find( stat => stat.querySelector( '.value' ) !== null &&
			/^films?$/i.test( stat.querySelector( '.definition' )?.textContent?.trim() ?? '' ) ) ?? null;

	}

	addHoursStat( filmsStat: HTMLElement ) {

		// Cloned so that it looks like the other stats, minus the link to the member's films
		const stat = filmsStat.cloneNode( true ) as HTMLElement;
		stat.classList.add( 'extras-hours-stat' );
		[ stat, ...stat.querySelectorAll( 'a' ) ].forEach( element => element.removeAttribute( 'href' ) );
		stat.querySelector( '.definition' )!.textContent = 'Hours';

		this.hoursStat = stat;
		this.hoursValue = stat.querySelector<HTMLElement>( '.value' )!;
		this.hoursValue.textContent = '–';
		this.hoursControl = this.extensionHelpers.createElement( 'div', { class: 'extras-hours-control' } ) as HTMLElement;
		stat.append( this.hoursControl );

		filmsStat.before( stat );

	}

	showRecord( record: WatchedHoursRecord | null ) {

		if ( record === null ) {

			// Never calculated without asking, as it can take a lot of requests
			this.showButton( 'Calculate hours' );
			return;

		}

		this.hoursValue!.textContent = Math.round( record.totalMinutes / 60 ).toLocaleString( 'en-US' );

		if ( ! record.complete ) {

			this.showButton( 'Finish calculation' );

		} else if ( record.totalFilms !== this.filmCount ) {

			this.showButton( 'Update hours' );

		} else {

			this.hoursControl!.replaceChildren();

		}

	}

	showButton( label: string ) {

		const button = this.extensionHelpers.createElement( 'button', { class: 'extras-hours-button', type: 'button' } ) as HTMLElement;
		button.textContent = `↻ ${label}`;
		button.addEventListener( 'click', () => this.calculate() );
		this.hoursControl!.replaceChildren( button );

	}

	async calculate() {

		const progress = this.extensionHelpers.createElement( 'span', { class: 'extras-hours-progress' } ) as HTMLElement;
		progress.textContent = 'Calculating…';
		this.hoursControl!.replaceChildren( progress );

		try {

			this.showRecord( await this.hoursHelper.calculate( this.username, this.filmCount, ( phase, done, total ) => {

				progress.textContent = `${phase === 'list' ? 'Listing' : 'Runtimes'} ${done}/${total}`;

			} ) );

		} catch ( error ) {

			console.error( 'Letterboxd Extras | Unable to calculate the hours watched', error );
			this.showButton( 'Resume calculation' );

		}

	}

}
