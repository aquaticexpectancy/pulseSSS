import Foundation

/// Sits between the Air and the relay: applies the admin panel's override, then the delay.
///
/// The Air drives it (about one reading a second, in the background too). A 1 s timer keeps fake modes
/// and the delay moving when the Air isn't sending, but iOS only runs it while the app is open: with the
/// screen locked and no Air connected, nothing wakes the app, so fakes pause until you open it again.
final class Pipeline: ObservableObject {
    /// What viewers are being sent right now (nil = away).
    @Published private(set) var sent: Int?

    private let admin: Admin
    private let relay: Relay
    private var real: Int?
    private var lastReal: Date?
    private var walk: Int?
    private var queue: [(t: Date, bpm: Int?)] = []
    private var wasLive = true  // so the first "away" tells the relay
    private var timer: Timer?

    init(admin: Admin, relay: Relay) {
        self.admin = admin
        self.relay = relay
        timer = Timer.scheduledTimer(withTimeInterval: 1, repeats: true) { [weak self] _ in self?.tick() }
    }

    /// A real reading from the Air.
    func reading(_ bpm: Int) {
        real = bpm
        lastReal = Date()
        step()
    }

    /// The Air was released or lost.
    func stopped() {
        real = nil
        lastReal = nil
        step()
        if admin.delay > 0 {
            // The "away" sits in the delay queue too; send it once its time comes.
            DispatchQueue.main.asyncAfter(deadline: .now() + admin.delay + 0.2) { [weak self] in self?.flush() }
        }
    }

    /// Admin panel "send now": posts what viewers would see right now, skipping the delay and rate limit.
    func sendNow() {
        relay.send(bpm: current(advance: false), track: admin.currentTrack)
    }

    private func tick() {
        // While the Air is sending, its readings drive things.
        if let lastReal, Date().timeIntervalSince(lastReal) < 2.5 { return }
        step()
    }

    private func step() {
        queue.append((Date(), current(advance: true)))
        if queue.count > 600 { queue.removeFirst(queue.count - 600) }
        flush()
    }

    /// Sends the newest queued value that has waited long enough.
    private func flush() {
        let cutoff = Date().addingTimeInterval(-admin.delay)
        guard let i = queue.lastIndex(where: { $0.t <= cutoff }) else { return }
        let out = queue[i].bpm
        queue.removeFirst(i + 1)
        sent = out
        if let out {
            relay.reading(out, track: admin.currentTrack)
        } else if wasLive {
            relay.stopped()
        }
        wasLive = out != nil
    }

    private func current(advance: Bool) -> Int? {
        switch admin.mode {
        case .off:
            return real
        case .offset:
            return real.map { Self.clamp($0 + admin.offset) }
        case .fixed:
            return Self.clamp(admin.fixedBPM)
        case .range:
            let lo = min(admin.rangeLow, admin.rangeHigh), hi = max(admin.rangeLow, admin.rangeHigh)
            var v = walk ?? (lo + hi) / 2
            if advance { v += Int.random(in: -2...2) }
            v = min(max(v, lo), hi)
            if advance { walk = v }
            return Self.clamp(v)
        case .away:
            return nil
        }
    }

    /// The relay only accepts 21-259.
    private static func clamp(_ bpm: Int) -> Int { min(max(bpm, 30), 250) }
}
