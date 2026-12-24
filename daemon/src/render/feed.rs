//! What a capture layer shows: a thread of its own takes the pictures, and
//! drawing uses the newest one. A window that takes long to draw itself, or
//! never answers, then holds up nothing but its own picture.

use std::sync::{Arc, Mutex, Weak};
use std::time::{Duration, Instant};

use tiny_skia::Pixmap;

use super::canvas::pixmap_from_rgba;
use super::theme::{Content, Layer};
use crate::capture::{shown_size, Grabber, Shot, Source};

/// Nothing is captured once nobody has looked for this long: the panel is gone.
const IDLE_AFTER: Duration = Duration::from_secs(1);
/// A picture outlives its source by this much. The screen cannot be captured
/// for a moment while Windows asks for a password or permission.
const KEEP: Duration = Duration::from_secs(3);

struct State {
    picture: Option<Arc<Pixmap>>,
    /// Goes up whenever the picture is another one.
    version: u64,
    looked: Instant,
}

pub struct Feed {
    state: Arc<Mutex<State>>,
}

impl Feed {
    /// Captures what `layer` names; `None` while it names nothing.
    pub fn of(layer: &Layer) -> Option<Feed> {
        let c = &layer.content;
        let source = match c.text("source", "").as_str() {
            "window" => Source::Window(c.text("windowId", "").parse().ok()?),
            "monitor" => Source::Region {
                x: c.clamped("x", -32000.0, 32000.0, 0.0).round() as i32,
                y: c.clamped("y", -32000.0, 32000.0, 0.0).round() as i32,
                width: c.clamped("width", 16.0, 8000.0, 240.0).round() as u32,
                height: c.clamped("height", 16.0, 8000.0, 240.0).round() as u32,
            },
            _ => return None,
        };
        let (size, fit) = ((layer.transform.width, layer.transform.height), layer.transform.fit.clone());
        Feed::start(c.clamped("fps", 1.0, 30.0, 5.0), move || {
            let mut grabber = Grabber::new();
            move || grabber.grab(&source, |from| shown_size(from, size, &fit))
        })
    }

    /// `make` runs on the new thread, because what it makes is tied to one.
    fn start<G>(fps: f32, make: impl FnOnce() -> G + Send + 'static) -> Option<Feed>
    where
        G: FnMut() -> Result<Option<Shot>, String>,
    {
        let state = Arc::new(Mutex::new(State { picture: None, version: 0, looked: Instant::now() }));
        let shared = Arc::downgrade(&state);
        let period = Duration::from_secs_f32(1.0 / fps);
        let started = std::thread::Builder::new().name("aio-capture".into()).spawn(move || run(shared, period, make()));
        started.ok().map(|_| Feed { state })
    }

    /// The version of the picture and the picture itself, if there is one.
    pub fn look(&self) -> (u64, Option<Arc<Pixmap>>) {
        let mut state = self.state.lock().unwrap();
        state.looked = Instant::now();
        (state.version, state.picture.clone())
    }
}

/// Ends once the feed is dropped. Nobody waits for that: a thread held up
/// inside a window that does not answer ends whenever the window lets it.
fn run(shared: Weak<Mutex<State>>, period: Duration, mut grab: impl FnMut() -> Result<Option<Shot>, String>) {
    let mut held: Vec<u8> = Vec::new();
    let mut good = Instant::now();
    loop {
        let began = Instant::now();
        let Some(looked) = shared.upgrade().map(|state| state.lock().unwrap().looked) else { return };
        if looked.elapsed() > IDLE_AFTER {
            std::thread::sleep(Duration::from_millis(100));
            good = Instant::now();
            continue;
        }
        let shot = grab();
        let Some(state) = shared.upgrade() else { return };
        match shot {
            Ok(Some(shot)) => {
                good = Instant::now();
                let mut state = state.lock().unwrap();
                let same = state.picture.as_ref().is_some_and(|p| p.width() == shot.width);
                if !same || shot.rgba != held {
                    state.picture = pixmap_from_rgba(shot.width, shot.height, &shot.rgba).map(Arc::new);
                    state.version += 1;
                    held = shot.rgba;
                }
            }
            Ok(None) => good = Instant::now(),
            Err(_) if good.elapsed() < KEEP => {}
            Err(_) => {
                // A closed window is a normal state: the layer goes transparent.
                let mut state = state.lock().unwrap();
                if state.picture.take().is_some() {
                    state.version += 1;
                }
            }
        }
        drop(state);
        // At least a little rest, however long the capture took.
        std::thread::sleep(period.saturating_sub(began.elapsed()).max(Duration::from_millis(5)));
    }
}

#[cfg(test)]
impl Feed {
    pub fn fake(mut shade: impl FnMut(u32) -> u8 + Send + 'static) -> Feed {
        let mut taken = 0;
        let grab = move || {
            taken += 1;
            Ok(Some(Shot { width: 8, height: 8, rgba: [shade(taken), 0, 0, 255].repeat(64) }))
        };
        Feed::start(30.0, move || grab).unwrap()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU32, Ordering};

    fn wait(what: &str, mut done: impl FnMut() -> bool) {
        let began = Instant::now();
        while !done() {
            assert!(began.elapsed() < Duration::from_secs(8), "{what}");
            std::thread::sleep(Duration::from_millis(5));
        }
    }

    #[test]
    fn the_same_picture_again_is_not_a_new_one() {
        let feed = Feed::fake(|taken| if taken < 10 { 50 } else { 90 });
        wait("no picture", || feed.look().1.is_some());
        assert_eq!(feed.look().0, 1);
        wait("the change was missed", || feed.look().0 == 2);
        std::thread::sleep(Duration::from_millis(200));
        assert_eq!(feed.look().0, 2);
    }

    #[test]
    fn capturing_stops_when_nobody_looks_and_ends_with_the_feed() {
        let taken = Arc::new(AtomicU32::new(0));
        let count = taken.clone();
        let feed = Feed::fake(move |n| {
            count.store(n, Ordering::Relaxed);
            n as u8
        });
        wait("no picture", || feed.look().1.is_some());
        std::thread::sleep(IDLE_AFTER + Duration::from_millis(200));
        let idle = taken.load(Ordering::Relaxed);
        std::thread::sleep(Duration::from_millis(400));
        assert_eq!(taken.load(Ordering::Relaxed), idle, "captured with nobody looking");
        wait("it did not start again", || {
            feed.look();
            taken.load(Ordering::Relaxed) > idle
        });
        drop(feed);
        wait("the thread goes on", || Arc::strong_count(&taken) == 1);
    }

    /// Looking never waits for a capture, and dropping the feed does not either.
    #[test]
    fn a_capture_that_hangs_holds_up_nothing() {
        let began = Instant::now();
        let feed = Feed::start(30.0, || || {
            std::thread::sleep(Duration::from_secs(5));
            Err("late".into())
        })
        .unwrap();
        std::thread::sleep(Duration::from_millis(50));
        for _ in 0..100 {
            assert!(feed.look().1.is_none());
        }
        drop(feed);
        assert!(began.elapsed() < Duration::from_secs(1));
    }
}
