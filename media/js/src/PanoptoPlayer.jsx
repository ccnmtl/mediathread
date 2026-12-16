import {
    useEffect, useId, useRef, useState
} from 'react';
import PropTypes from 'prop-types';

/**
 * React wrapper around the Panopto Embed API:
 * https://support.panopto.com/s/article/Learn-About-Panopto-Embed-API
 *
 * The API script (embedapi.min.js) is loaded in course_detail.html and
 * defines the globals EmbedApi, PlayerState and ApiError.
 *
 * Pass `ref` to get a react-player-like adapter (see makeAdapter), and
 * `onProgress` to get {playedSeconds} periodically while playing.
 *
 * Callbacks receive the EmbedApi instance, which exposes:
 *   playVideo(), pauseVideo(), stopVideo(), loadVideo(), seekTo(seconds),
 *   getCurrentTime(), getDuration(), getState(), getIsPaused(),
 *   setPlaybackRate(rate), getPlaybackRate(), setVolume(v), getVolume(),
 *   muteVideo(), unmuteVideo(), isMuted(), enableCaptions(track),
 *   disableCaptions(), hasCaptions(), getCaptionTracks(),
 *   getSelectedCaptionTrack(), getVideoUrl(), getQualityCount(),
 *   setBitrate(level)
 *
 * videoParams (all optional): interactivity ('all' | 'search' | 'none'),
 * showtitle, autohide, offerviewer, autoplay, showbrand, hideoverlay
 * (booleans), start (seconds).
 */

// Mirrors the PlayerState global defined by embedapi.min.js.
export const PlayerState = (
    typeof window !== 'undefined' && window.PlayerState
) || {
    Ended: 0,
    Playing: 1,
    Paused: 2,
};

// Mirrors the ApiError global, passed to onError.
export const ApiError = (typeof window !== 'undefined' &&
                         window.ApiError) || {
    PlayNotAllowed: 'playNotAllowed',
    PlayWithSoundNotAllowed: 'playWithSoundNotAllowed',
    MediaPlayerError: 'mediaPlayerError',
    NoAccess: 'noAccess',
    Unknown: 'unknown',
};

// How often to report progress while playing, in ms. The Embed API has
// no time-update event, only play/pause/end state changes.
const PROGRESS_INTERVAL = 250;

/**
 * Wrap an EmbedApi instance in the interface AssetDetail expects of a
 * react-player ref: getCurrentTime(), playVideo()/pauseVideo(),
 * play()/pause(), and a currentTime property that seeks when set.
 */
const makeAdapter = function(player) {
    // Until onReady the player is on its splash screen: playVideo() and
    // seekTo() do nothing there, and loadVideo() is what starts playback.
    // Queue a seek made before then and apply it from onReady.
    let pendingSeek = null;
    let loading = false;

    const ensureLoaded = () => {
        if (player.isReady) return true;
        if (!loading) {
            loading = true;
            player.loadVideo();
        }
        return false;
    };

    const play = () => {
        if (ensureLoaded()) player.playVideo();
    };
    const pause = () => {
        if (player.isReady) player.pauseVideo();
    };
    const seekTo = (seconds) => {
        if (ensureLoaded()) {
            player.seekTo(seconds);
        } else {
            pendingSeek = seconds;
        }
    };
    const getCurrentTime = () => {
        if (!player.isReady && pendingSeek !== null) return pendingSeek;
        return Number(player.getCurrentTime()) || 0;
    };

    return {
        embedApi: player,
        getCurrentTime,
        getDuration: () => Number(player.getDuration()) || 0,
        playVideo: play,
        pauseVideo: pause,
        play,
        pause,
        seekTo,
        get paused() {
            return player.getIsPaused() !== false;
        },
        get currentTime() {
            return getCurrentTime();
        },
        set currentTime(seconds) {
            seekTo(seconds);
        },
        // Called from onReady.
        _onReady() {
            loading = false;
            if (pendingSeek !== null) {
                // The docs recommend pausing before seeking.
                player.pauseVideo();
                player.seekTo(pendingSeek);
                pendingSeek = null;
            }
        },
    };
};

const DEFAULT_VIDEO_PARAMS = {
    interactivity: 'none',
    showtitle: 'false',
};

export default function PanoptoPlayer({
    serverName,
    sessionId,
    videoParams = DEFAULT_VIDEO_PARAMS,
    onIframeReady,
    onReady,
    onStateChange,
    onPlaybackRateChange,
    onError,
    onLoginShown,
    onProgress,
    ref,
}) {
    // EmbedApi uses the container id in the iframe's URL and in its
    // postMessage routing, so strip the punctuation React puts in ids.
    const elementId = 'panopto-' + useId().replace(/[^a-zA-Z0-9]/g, '');

    // Keep the latest callbacks and ref without re-creating the player.
    const callbacksRef = useRef({});
    callbacksRef.current = {
        onIframeReady, onReady, onStateChange, onPlaybackRateChange, onError,
        onLoginShown, onProgress, ref
    };

    const videoParamsKey = JSON.stringify(videoParams);

    // Status reported by the player, tagged with the session it belongs
    // to, so a new session starts out as 'loading' without a reset.
    const playerKey = `${serverName}|${sessionId}|${videoParamsKey}`;
    const [reported, setReported] = useState({key: null, status: null});
    const setStatus = (key, status) => setReported({key, status});

    const apiMissing = typeof window === 'undefined' || !window.EmbedApi;
    let status = 'loading';
    if (apiMissing) {
        status = 'error';
    } else if (reported.key === playerKey) {
        status = reported.status;
    }

    useEffect(() => {
        if (!serverName || !sessionId) {
            return;
        }

        if (!window.EmbedApi) {
            console.error('Panopto EmbedApi is unavailable.');
            return;
        }

        // EmbedApi has no destroy method and its window message listener
        // can't be removed, so ignore events once this effect is cleaned up.
        let active = true;

        const container = document.getElementById(elementId);
        let progressTimer = null;

        const setRef = (value) => {
            const r = callbacksRef.current.ref;
            if (typeof r === 'function') {
                r(value);
            } else if (r) {
                r.current = value;
            }
        };

        const stopProgress = () => {
            clearInterval(progressTimer);
            progressTimer = null;
        };
        const startProgress = () => {
            if (progressTimer) return;
            progressTimer = setInterval(() => {
                const cb = callbacksRef.current.onProgress;
                if (active && cb) {
                    cb({playedSeconds: adapter.getCurrentTime()});
                }
            }, PROGRESS_INTERVAL);
        };

        const player = new window.EmbedApi(elementId, {
            width: '100%',
            height: '100%',
            serverName,
            sessionId,
            videoParams: JSON.parse(videoParamsKey),
            events: {
                onIframeReady: () => {
                    if (!active) return;
                    // The splash screen is showing; the user can start
                    // playback from here.
                    setStatus(playerKey, 'ready');
                    const cb = callbacksRef.current.onIframeReady;
                    if (cb) cb(player);
                },
                onReady: () => {
                    if (!active) return;
                    adapter._onReady();
                    const cb = callbacksRef.current.onReady;
                    if (cb) cb(player);
                },
                onStateChange: (state) => {
                    if (!active) return;
                    if (state === PlayerState.Playing) {
                        startProgress();
                    } else {
                        stopProgress();
                    }
                    const cb = callbacksRef.current.onStateChange;
                    if (cb) cb(state, player);
                },
                onPlaybackRateChange: () => {
                    if (!active) return;
                    const cb = callbacksRef.current.onPlaybackRateChange;
                    if (cb) cb(player.getPlaybackRate(), player);
                },
                onLoginShown: () => {
                    if (!active) return;
                    setStatus(playerKey, 'ready');
                    const cb = callbacksRef.current.onLoginShown;
                    if (cb) cb(player);
                },
                onError: (error) => {
                    if (!active) return;
                    // Autoplay refusals leave a usable player.
                    if (error !== ApiError.PlayNotAllowed &&
                        error !== ApiError.PlayWithSoundNotAllowed) {
                        setStatus(playerKey, 'error');
                    }
                    const cb = callbacksRef.current.onError;
                    if (cb) cb(error, player);
                },
            },
        });

        const adapter = makeAdapter(player);
        setRef(adapter);

        return () => {
            active = false;
            stopProgress();
            setRef(null);
            // Remove the iframe EmbedApi created, so a new session
            // doesn't stack a second one in the same container.
            if (container) {
                container.replaceChildren();
            }
        };
    }, [elementId, playerKey, serverName, sessionId, videoParamsKey]);

    return (
        <div data-panopto-status={status}>
            <div id={elementId} className="embed-responsive-item" />

            {status === 'loading' && (
                <div role="status">Loading video...</div>
            )}
            {status === 'error' && (
                <div role="alert">This video could not be loaded.</div>
            )}
        </div>
    );
}

PanoptoPlayer.propTypes = {
    serverName: PropTypes.string.isRequired,
    sessionId: PropTypes.string.isRequired,
    videoParams: PropTypes.objectOf(PropTypes.oneOfType([
        PropTypes.string, PropTypes.number, PropTypes.bool
    ])),
    onIframeReady: PropTypes.func,
    onReady: PropTypes.func,
    onStateChange: PropTypes.func,
    onPlaybackRateChange: PropTypes.func,
    onError: PropTypes.func,
    onLoginShown: PropTypes.func,
    onProgress: PropTypes.func,
    ref: PropTypes.oneOfType([
        PropTypes.func,
        PropTypes.shape({current: PropTypes.any})
    ]),
};
