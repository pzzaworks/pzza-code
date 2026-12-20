// The web view's frame rate. WebKit keeps a page's rendering updates (every
// requestAnimationFrame, so terminal scrolling and animations) near 60 fps
// even on a 120 Hz ProMotion display, unless its "prefer near 60fps" feature
// is off. The feature is read only when a web view is created, so each window
// is built from a configuration that turns it off.

use objc2::rc::Retained;
use objc2::runtime::{AnyClass, AnyObject, Bool};
use objc2::{msg_send, sel, MainThreadMarker};
use objc2_foundation::NSString;
use objc2_web_kit::WKWebViewConfiguration;

const NEAR_60_FPS: &str = "PreferPageRenderingUpdatesNear60FPSEnabled";

/// A web view configuration that renders at the display's full rate. WebKit
/// offers the switch only through its feature list: a WebKit without the
/// feature (or the list) keeps its default and the window still opens.
pub fn full_rate_configuration(mtm: MainThreadMarker) -> Retained<WKWebViewConfiguration> {
    let configuration = unsafe { WKWebViewConfiguration::new(mtm) };
    unsafe {
        let preferences = configuration.preferences();
        let Some(class) = AnyClass::get(c"WKPreferences") else { return configuration };
        let lists: bool = msg_send![class, respondsToSelector: sel!(_features)];
        let sets: bool = msg_send![&*preferences, respondsToSelector: sel!(_setEnabled:forFeature:)];
        if !lists || !sets {
            return configuration;
        }
        let features: Option<Retained<AnyObject>> = msg_send![class, _features];
        let Some(features) = features else { return configuration };
        let count: usize = msg_send![&*features, count];
        for index in 0..count {
            let feature: Retained<AnyObject> = msg_send![&*features, objectAtIndex: index];
            let key: Option<Retained<NSString>> = msg_send![&*feature, key];
            if key.is_some_and(|key| key.to_string() == NEAR_60_FPS) {
                let _: () = msg_send![&*preferences, _setEnabled: Bool::NO, forFeature: &*feature];
                break;
            }
        }
    }
    configuration
}
