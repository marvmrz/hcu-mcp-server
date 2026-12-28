import SwiftUI

/// Rote Hinweiszeile, wenn etwas schiefging.
struct ErrorBanner: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        if let error = model.error {
            HStack(alignment: .top) {
                Image(systemName: "exclamationmark.triangle.fill").accessibilityHidden(true)
                Text(error).frame(maxWidth: .infinity, alignment: .leading)
                Button { model.error = nil } label: { Image(systemName: "xmark") }
                    .accessibilityLabel("Hinweis schließen")
            }
            .font(.callout)
            .foregroundStyle(Theme.accent)
            .padding(12)
            .background(Theme.accentSoft, in: RoundedRectangle(cornerRadius: 14))
        }
    }
}

struct DemoBadge: View {
    @Environment(AppModel.self) private var model
    var body: some View {
        if model.isDemo {
            Button { model.signOut() } label: {
                Text("Demo · beenden").font(.caption.weight(.semibold))
                    .padding(.horizontal, 10).padding(.vertical, 6)
                    .background(Theme.coolSoft, in: Capsule())
                    .foregroundStyle(Theme.cool)
            }
        }
    }
}

struct SectionTitle: View {
    var title: String
    var trailing: String? = nil
    var body: some View {
        HStack(alignment: .firstTextBaseline) {
            Text(title).font(.title3.weight(.semibold))
            Spacer()
            if let trailing { Text(trailing).font(.footnote).foregroundStyle(Theme.secondary) }
        }
        .padding(.top, 6)
    }
}

/// Dunkle Karte mit dem, was die KI gerade tut.
struct AICard: View {
    var summary: String
    var footer: String
    @State private var expanded = false

    var body: some View {
        let more = MarkdownText.blockCount(summary) > 1
        VStack(alignment: .leading, spacing: 6) {
            Label("KI REGELT DIE WOHNUNG", systemImage: "sparkles")
                .font(.caption.weight(.semibold)).foregroundStyle(Theme.inkAccent)
            MarkdownText(text: summary, selectable: false, maxBlocks: expanded ? nil : 1)
                .font(.subheadline).foregroundStyle(.white)
            if more {
                Button(expanded ? "Weniger" : "Ganzer Bericht") {
                    withAnimation(.snappy) { expanded.toggle() }
                }
                .font(.caption.weight(.semibold))
                .foregroundStyle(Theme.inkAccent)
            }
            Text(footer).font(.caption).foregroundStyle(Color(hex: 0xBDB8AE))
        }
        .padding(16)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Theme.ink, in: RoundedRectangle(cornerRadius: 18, style: .continuous))
    }
}

/// Runder Schalter für +/− mit großer Trefferfläche.
struct RoundButton: View {
    var symbol: String
    var label: String
    var fg: Color
    var bg: Color
    var size: CGFloat = 56
    var action: () -> Void

    var body: some View {
        Button(action: action) {
            Image(systemName: symbol).font(.title2.weight(.semibold))
                .frame(width: size, height: size)
                .background(bg, in: Circle())
                .foregroundStyle(fg)
        }
        .accessibilityLabel(label)
    }
}
