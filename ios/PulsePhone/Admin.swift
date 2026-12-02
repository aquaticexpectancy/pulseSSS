import Foundation

/// The admin panel's settings (long-press "pulseSSS" on the main screen). Saved on the phone, so they
/// survive restarts, including iOS relaunching the app in the background for Bluetooth.
final class Admin: ObservableObject {
    enum Mode: String, CaseIterable, Identifiable {
        case off, offset, fixed, range, away
        var id: String { rawValue }

        /// Whether this mode needs real readings from the Air. The others send on their own.
        var needsAir: Bool { self == .off || self == .offset }
    }

    /// Seconds to hold each reading before sending it, to line up with a delayed stream.
    @Published var delay: Double { didSet { Self.store.set(delay, forKey: "admin.delay") } }

    @Published var mode: Mode { didSet { Self.store.set(mode.rawValue, forKey: "admin.mode") } }
    /// Added to the real reading in `.offset`.
    @Published var offset: Int { didSet { Self.store.set(offset, forKey: "admin.offset") } }
    /// Sent as-is in `.fixed`.
    @Published var fixedBPM: Int { didSet { Self.store.set(fixedBPM, forKey: "admin.fixed") } }
    /// `.range` drifts around between these two.
    @Published var rangeLow: Int { didSet { Self.store.set(rangeLow, forKey: "admin.low") } }
    @Published var rangeHigh: Int { didSet { Self.store.set(rangeHigh, forKey: "admin.high") } }

    /// Now playing, typed in by hand (iOS doesn't let apps see what SoundCloud is playing).
    @Published var trackOn: Bool { didSet { Self.store.set(trackOn, forKey: "admin.trackOn") } }
    @Published var track: String { didSet { Self.store.set(track, forKey: "admin.track") } }

    private static let store = UserDefaults.standard

    init() {
        let s = Self.store
        delay = s.object(forKey: "admin.delay") as? Double ?? 0
        mode = Mode(rawValue: s.string(forKey: "admin.mode") ?? "") ?? .off
        offset = s.object(forKey: "admin.offset") as? Int ?? 0
        fixedBPM = s.object(forKey: "admin.fixed") as? Int ?? 80
        rangeLow = s.object(forKey: "admin.low") as? Int ?? 70
        rangeHigh = s.object(forKey: "admin.high") as? Int ?? 90
        trackOn = s.object(forKey: "admin.trackOn") as? Bool ?? false
        track = s.string(forKey: "admin.track") ?? ""
    }

    /// The track to send, or nil when the toggle is off or nothing is typed.
    var currentTrack: String? {
        let text = track.trimmingCharacters(in: .whitespacesAndNewlines)
        return trackOn && !text.isEmpty ? String(text.prefix(120)) : nil
    }

    /// Anything that changes what viewers see, for the reminder on the main screen.
    var summary: String? {
        var parts: [String] = []
        switch mode {
        case .off: break
        case .offset: parts.append("offset \(offset >= 0 ? "+" : "")\(offset)")
        case .fixed: parts.append("fixed \(fixedBPM)")
        case .range: parts.append("range \(min(rangeLow, rangeHigh))-\(max(rangeLow, rangeHigh))")
        case .away: parts.append("forced away")
        }
        if delay > 0 { parts.append("delay \(Int(delay)) s") }
        return parts.isEmpty ? nil : parts.joined(separator: " · ")
    }
}
