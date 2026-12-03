import SwiftUI

/// The admin panel. Opened by long-pressing "pulseSSS" at the bottom of the main screen.
struct AdminView: View {
    @ObservedObject var admin: Admin
    @ObservedObject var pipeline: Pipeline
    @ObservedObject var relay: Relay
    @ObservedObject var heart: HeartRate
    @Environment(\.dismiss) private var dismiss
    @State private var linkMessage: String?
    @State private var prankDraft: String?

    var body: some View {
        NavigationStack {
            Form {
                now
                delay
                override
                nowPlaying
                scrapers
                tools
                log
            }
            .scrollContentBackground(.hidden)
            .background(Look.bg.ignoresSafeArea())
            .font(Look.mono(13))
            .tint(Look.text)
            .onAppear { relay.loadShield() }
            .navigationTitle("admin")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("done") { dismiss() }.font(Look.mono(13))
                }
            }
        }
        .preferredColorScheme(.dark)
    }

    // MARK: - Sections

    private var now: some View {
        Section {
            row("air", heart.bpm.map { "\($0) bpm" } ?? "no reading")
            row("sending", pipeline.sent.map { "\($0) bpm" } ?? "away")
            row("relay", relayText)
            row("posts every", "\(Int(relay.interval)) s")
        } header: { header("now") }
    }

    private var delay: some View {
        Section {
            HStack {
                Slider(value: $admin.delay, in: 0...60, step: 1)
                Text("\(Int(admin.delay)) s").frame(width: 44, alignment: .trailing)
            }
        } header: { header("delay") } footer: {
            footer("holds each reading this long before sending, to match your stream delay.")
        }
    }

    private var override: some View {
        Section {
            Picker("mode", selection: $admin.mode) {
                ForEach(Admin.Mode.allCases) { Text($0.rawValue).tag($0) }
            }
            .pickerStyle(.segmented)

            switch admin.mode {
            case .off:
                EmptyView()
            case .offset:
                Stepper("offset \(admin.offset >= 0 ? "+" : "")\(admin.offset)", value: $admin.offset, in: -60...60)
            case .fixed:
                Stepper("\(admin.fixedBPM) bpm", value: $admin.fixedBPM, in: 40...220)
            case .range:
                Stepper("low \(admin.rangeLow)", value: $admin.rangeLow, in: 40...admin.rangeHigh)
                Stepper("high \(admin.rangeHigh)", value: $admin.rangeHigh, in: admin.rangeLow...220)
            case .away:
                Text("the site shows away while this is on.").foregroundColor(Look.dim)
            }
        } header: { header("override") } footer: {
            footer(overrideHelp)
        }
    }

    private var nowPlaying: some View {
        Section {
            Toggle("show what i'm playing", isOn: $admin.trackOn)
            if admin.trackOn {
                TextField("artist - song", text: $admin.track)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .submitLabel(.done)
            }
        } header: { header("now playing") } footer: {
            footer("soundcloud doesn't let other apps see what it's playing, so type it here. it's sent with every reading. playing in scandium (link it under tools) shows the live track instead.")
        }
    }

    private var scrapers: some View {
        Section {
            if let shield = relay.shield {
                Picker("scrapers", selection: Binding(get: { shield.scrapers }, set: { relay.setScrapers($0) })) {
                    Text("off").tag("off")
                    Text("fake").tag("fake")
                    Text("prank").tag("prank")
                    Text("climb").tag("climb")
                    Text("block").tag("block")
                }
                .pickerStyle(.segmented)
                if shield.scrapers == "prank" {
                    HStack {
                        TextField("your message (blank = built-in ones)", text: Binding(
                            get: { prankDraft ?? shield.prank }, set: { prankDraft = $0 }))
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled()
                            .submitLabel(.done)
                            .onSubmit { savePrank() }
                        if let draft = prankDraft, draft != shield.prank {
                            Button("save") { savePrank() }
                        }
                    }
                }
                Toggle("honeypot", isOn: Binding(get: { shield.honeypot }, set: { relay.setHoneypot($0) }))
                row("fooled right now", "\(shield.decoys)")
                if shield.honeypot {
                    row("caught", "\(shield.trapped.count)")
                    ForEach(shield.trapped) { trap in
                        VStack(alignment: .leading, spacing: 2) {
                            HStack {
                                Text(trap.ip)
                                Spacer()
                                Text(trap.country).foregroundColor(Look.dim)
                            }
                            Text("\(trap.hits) hits · last \(trap.at.formatted(.relative(presentation: .named)))")
                                .font(Look.mono(11)).foregroundColor(Look.dim)
                            Text(trap.ua.isEmpty ? "no user agent" : trap.ua)
                                .font(Look.mono(11)).foregroundColor(Look.dim).lineLimit(2)
                        }
                        .textSelection(.enabled)
                    }
                    if !shield.trapped.isEmpty {
                        Button("clear caught list") { relay.clearTrapped() }
                    }
                }
                Button("refresh") { relay.loadShield() }
            } else {
                Text(relay.shieldError ?? "loading...").foregroundColor(Look.dim)
                Button("try again") { relay.loadShield() }
            }
            if relay.shield != nil, let error = relay.shieldError {
                Text(error).foregroundColor(Look.text)
            }
        } header: { header("scrapers") } footer: {
            footer("fake: scripts and bots reading your feed get a made-up heart rate that looks real. prank: rotating messages and silly numbers, 9999 viewers and a rickroll as now playing. climb: a believable heart rate that only ever goes up (works even if they read it as a number). block: they get nothing. honeypot: a hidden link only bots follow. anyone who opens it is caught for 7 days and gets fake data everywhere (nothing, if block is on).")
        }
    }

    private func savePrank() {
        if let draft = prankDraft { relay.setPrank(draft) }
        prankDraft = nil
    }

    private var tools: some View {
        Section {
            Button("send now") { pipeline.sendNow() }
                .disabled(!relay.paired)
            Button("reconnect the air") { heart.reconnect() }
                .disabled(heart.state == .released)
            Button("link scandium") {
                relay.linkScandium { opened in
                    linkMessage = opened ? nil : "scandium isn't installed (or is the original, not the pulseSSS fork)."
                }
            }
            .disabled(!relay.paired)
            if let linkMessage {
                Text(linkMessage).foregroundColor(Look.dim)
            }
        } header: { header("tools") }
    }

    private var log: some View {
        Section {
            if relay.log.isEmpty {
                Text("nothing sent yet").foregroundColor(Look.dim)
            }
            ForEach(relay.log.reversed()) { entry in
                VStack(alignment: .leading, spacing: 2) {
                    HStack {
                        Text(entry.at, format: .dateTime.hour().minute().second())
                        Text(entry.bpm.map { "\($0)" } ?? "away")
                        Spacer()
                        Text(entry.result).foregroundColor(entry.result == "ok" ? Look.dim : Look.text)
                    }
                    if let track = entry.track {
                        Text("♪ \(track)").font(Look.mono(11)).foregroundColor(Look.dim).lineLimit(1)
                    }
                }
            }
        } header: { header("last sends") }
    }

    // MARK: - Bits

    private var relayText: String {
        switch relay.health {
        case .unpaired: return "not paired"
        case .idle: return "waiting"
        case .ok: return relay.viewers == 1 ? "ok · 1 watching" : "ok · \(relay.viewers) watching"
        case .offline: return "can't reach"
        case .rejected: return "pairing rejected"
        }
    }

    private var overrideHelp: String {
        switch admin.mode {
        case .off: return "sends your real heart rate."
        case .offset: return "adds this to your real heart rate. needs the air."
        case .fixed, .range:
            return "sends this instead of the air. with the screen locked it only keeps going while the air is connected."
        case .away: return "nothing is sent until you switch it off."
        }
    }

    private func row(_ label: String, _ value: String) -> some View {
        HStack {
            Text(label).foregroundColor(Look.dim)
            Spacer()
            Text(value)
        }
    }

    private func header(_ text: String) -> some View {
        Text(text).font(Look.mono(11)).foregroundColor(Look.dim).textCase(nil)
    }

    private func footer(_ text: String) -> some View {
        Text(text).font(Look.mono(11)).foregroundColor(Look.dim)
    }
}
