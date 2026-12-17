import SwiftUI

struct HomeView: View {
    @Environment(AppModel.self) private var model
    @State private var category: Category = .all

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    header
                    ErrorBanner()
                    if let home = model.home {
                        content(home)
                    } else {
                        ProgressView().frame(maxWidth: .infinity, minHeight: 200)
                    }
                }
                .padding(.horizontal, 20)
                .padding(.bottom, 24)
            }
            .refreshable { await model.refresh() }
            .background(Theme.background.ignoresSafeArea())
            .navigationDestination(for: Room.self) { RoomView(roomId: $0.id, name: $0.name) }
            .toolbar(.hidden, for: .navigationBar)
            .task {
                // Solange die Übersicht offen ist, jede Minute aktualisieren.
                while !Task.isCancelled {
                    await model.refresh()
                    try? await Task.sleep(for: .seconds(60))
                }
            }
        }
    }

    private var header: some View {
        HStack(alignment: .bottom) {
            VStack(alignment: .leading, spacing: 2) {
                Text(greeting).font(.subheadline).foregroundStyle(Theme.secondary)
                Text("Zuhause").font(.largeTitle.bold())
            }
            Spacer()
            DemoBadge()
            if let people = model.home?.presence.people, !people.isEmpty {
                PresencePill(people: people)
            }
        }
        .padding(.top, 12)
    }

    private var greeting: String {
        let h = Calendar.current.component(.hour, from: .now)
        let hello = h < 11 ? "Guten Morgen" : h < 18 ? "Hallo" : "Guten Abend"
        guard let me = model.home?.me?.device, let person = model.home?.presence.people.first(where: { $0.device == me }) else { return hello }
        return "\(hello) \(person.name)"
    }

    @ViewBuilder
    private func content(_ home: HomeState) -> some View {
        if home.ai.enabled, let summary = home.ai.summary {
            NavigationLink { AIView(embedded: true) } label: {
                AICard(summary: summary, footer: "Zuletzt \(Format.relative(home.ai.lastRun)) · nächste Planung \(Format.time(home.ai.nextRun))")
            }
            .buttonStyle(.plain)
        }

        HStack(spacing: 10) {
            Tile(title: "Urlaub", value: home.vacation.active ? "bis \(Format.day(home.vacation.until))" : "Aus", active: home.vacation.active)
            Button {
                Task { await model.perform { try await model.service.setEco(!home.eco.active) } }
            } label: {
                Tile(title: "Eco-Modus", value: home.eco.active ? "An · \(Format.temp(home.eco.temperature)) °C" : "Aus", active: home.eco.active)
            }
            .buttonStyle(.plain)
        }

        if let setback = home.presence.setback, setback > 0 {
            Text("Alle sind unterwegs: die Heizung ist um \(Format.temp(setback)) °C abgesenkt.")
                .font(.footnote).foregroundStyle(Theme.cool)
                .padding(12).frame(maxWidth: .infinity, alignment: .leading)
                .background(Theme.coolSoft, in: RoundedRectangle(cornerRadius: 14))
        }

        if home.eco.active {
            Text("Eco aktiv: alle Räume auf Eco-Temperatur, die KI pausiert.")
                .font(.footnote).foregroundStyle(Theme.cool)
                .padding(12).frame(maxWidth: .infinity, alignment: .leading)
                .background(Theme.coolSoft, in: RoundedRectangle(cornerRadius: 14))
        }

        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 8) {
                ForEach(Category.allCases) { c in
                    Button { category = c } label: {
                        Text(c.label).font(.footnote.weight(.semibold))
                            .padding(.horizontal, 14).frame(height: 36)
                            .background(category == c ? Theme.text : Theme.card, in: Capsule())
                            .foregroundStyle(category == c ? Theme.background : Theme.text)
                            .overlay(Capsule().stroke(Theme.line, lineWidth: category == c ? 0 : 1))
                    }
                    .accessibilityAddTraits(category == c ? .isSelected : [])
                }
            }
            .padding(.horizontal, 20)
        }
        .padding(.horizontal, -20)

        if category.available {
            LazyVGrid(columns: [GridItem(.flexible(), spacing: 10), GridItem(.flexible(), spacing: 10)], spacing: 10) {
                ForEach(home.rooms) { room in
                    NavigationLink(value: room) { RoomTile(room: room) }.buttonStyle(.plain)
                }
            }
        } else {
            VStack(alignment: .leading, spacing: 8) {
                Text("Noch kein Bereich \(category.label)").font(.headline)
                Text("Sobald solche Geräte in der HCU angelernt sind, erscheinen sie hier: in der Übersicht, im jeweiligen Raum und für die KI. Was die KI damit tun darf, gibst du pro Bereich frei.")
                    .font(.subheadline).foregroundStyle(Theme.secondary)
            }
            .padding(18)
            .frame(maxWidth: .infinity, alignment: .leading)
            .overlay(RoundedRectangle(cornerRadius: 18).strokeBorder(style: StrokeStyle(lineWidth: 2, dash: [6, 5])).foregroundStyle(Theme.line))
        }
    }
}

private struct Tile: View {
    var title: String
    var value: String
    var active: Bool

    var body: some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(title).font(.caption).opacity(0.85)
            Text(value).font(.subheadline.weight(.semibold)).lineLimit(1).minimumScaleFactor(0.8)
        }
        .padding(.horizontal, 14).padding(.vertical, 12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(active ? Theme.cool : Theme.card, in: RoundedRectangle(cornerRadius: 16))
        .foregroundStyle(active ? .white : Theme.text)
    }
}

private struct RoomTile: View {
    var room: Room

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack {
                Text(room.name).font(.subheadline.weight(.semibold)).lineLimit(1)
                Spacer()
                if room.heating {
                    Image(systemName: "flame").font(.footnote.weight(.semibold)).foregroundStyle(Theme.accent).accessibilityLabel("heizt")
                }
                if room.mode == .manual {
                    Image(systemName: "hand.raised").font(.footnote).foregroundStyle(Theme.secondary).accessibilityLabel("von Hand")
                }
            }
            HStack(alignment: .firstTextBaseline, spacing: 2) {
                Text(Format.temp(room.actual)).font(.system(size: 26, weight: .semibold)).monospacedDigit()
                Text("°C").font(.callout).foregroundStyle(Theme.secondary)
            }
            Text("Ziel \(Format.temp(room.target)) °C" + (room.humidity.map { " · \(Int($0)) %" } ?? ""))
                .font(.caption).foregroundStyle(Theme.secondary)
        }
        .card()
    }
}

struct PresencePill: View {
    var people: [Person]

    var body: some View {
        let home = people.filter { $0.state == .home }.count
        HStack(spacing: -10) {
            ForEach(people.prefix(3)) { p in
                Text(String(p.name.prefix(1)))
                    .font(.footnote.weight(.semibold))
                    .frame(width: 30, height: 30)
                    .background(p.state == .home ? Theme.home : Theme.line, in: Circle())
                    .foregroundStyle(p.state == .home ? .white : Theme.secondary)
                    .overlay(Circle().stroke(Theme.card, lineWidth: 2))
            }
            Text("\(home) von \(people.count) da").font(.footnote.weight(.medium)).padding(.leading, 16)
        }
        .padding(.leading, 6).padding(.trailing, 12).frame(minHeight: 44)
        .background(Theme.card, in: Capsule())
        .accessibilityElement(children: .combine)
    }
}
