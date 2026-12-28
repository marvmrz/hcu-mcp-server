import SwiftUI
import UIKit

struct ChatView: View {
    @Environment(AppModel.self) private var model
    @State private var input = ""
    @State private var thinking = false
    @State private var confirmClear = false
    @State private var inputID = UUID()
    @FocusState private var focused: Bool

    private let suggestions = ["Mach's im Wohnzimmer zwei Grad wärmer", "Warum ist es im Schlafzimmer so kalt?", "Brauchen wir in einem Raum einen Offset?", "Wir fahren über Silvester weg"]

    var body: some View {
        VStack(spacing: 0) {
        ScrollViewReader { proxy in
            ScrollView {
                VStack(spacing: 12) {
                    if model.chat.isEmpty {
                        VStack(spacing: 8) {
                            Image(systemName: "sparkles").font(.title).foregroundStyle(Theme.accent).accessibilityHidden(true)
                        }
                        .padding(.vertical, 30)
                    }
                    ForEach(model.chat) { m in
                        Bubble(message: m, react: { react(m, $0) }, retry: { retry(m) })
                            .id(m.id)
                            .transition(.opacity)
                    }
                    if thinking {
                        TypingIndicator().frame(maxWidth: .infinity, alignment: .leading).id("thinking")
                    }
                }
                .padding(.horizontal, 16)
                .padding(.vertical, 12)
            }
            .defaultScrollAnchor(.bottom)
            .scrollDismissesKeyboard(.interactively)
            .onChange(of: model.chat.count) { scrollDown(proxy) }
            .onChange(of: thinking) { scrollDown(proxy) }
            .onChange(of: focused) { if focused { scrollDown(proxy) } }
            .onAppear { proxy.scrollTo(model.chat.last?.id, anchor: .bottom) }
        }
        // Eingabefeld unter der Liste (nicht darüber gelegt), damit nichts dahinter verschwindet.
        composer
        }
        .toolbar(.hidden, for: .tabBar)
        .screen("KI-Chat")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                Button { confirmClear = true } label: { Image(systemName: "square.and.pencil") }
                    .accessibilityLabel("Neuer Chat")
                    .disabled(model.chat.isEmpty || thinking)
            }
        }
        .confirmationDialog("Chat leeren?", isPresented: $confirmClear, titleVisibility: .visible) {
            Button("Neuer Chat", role: .destructive) { withAnimation { model.chat = [] } }
        } message: {
            Text("Der bisherige Verlauf auf diesem iPhone wird gelöscht. Was die KI geändert hat, bleibt.")
        }
    }

    private func scrollDown(_ proxy: ScrollViewProxy) {
        // Kurz warten, bis die neue Nachricht ausgemessen ist, dann ans Ende scrollen.
        Task { @MainActor in
            try? await Task.sleep(for: .milliseconds(60))
            withAnimation(.easeOut(duration: 0.25)) {
                if thinking { proxy.scrollTo("thinking", anchor: .bottom) } else { proxy.scrollTo(model.chat.last?.id, anchor: .bottom) }
            }
        }
    }

    private var composer: some View {
        VStack(spacing: 10) {
            if model.chat.isEmpty {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 8) {
                        ForEach(suggestions, id: \.self) { s in
                            Button(s) { send(s) }
                                .font(.footnote).foregroundStyle(Theme.text)
                                .padding(.horizontal, 14).frame(height: 36)
                                .background(Theme.card, in: Capsule()).overlay(Capsule().stroke(Theme.line))
                        }
                    }
                    .padding(.horizontal, 16)
                }
            }
            HStack(alignment: .bottom, spacing: 8) {
                TextField("Nachricht an die KI …", text: $input, axis: .vertical)
                    .lineLimit(1...5)
                    .focused($focused)
                    .id(inputID)
                    .padding(.horizontal, 18).padding(.vertical, 12)
                    .background(Theme.card, in: RoundedRectangle(cornerRadius: 24))
                    .overlay(RoundedRectangle(cornerRadius: 24).stroke(Theme.line))
                Button { send(input) } label: {
                    Image(systemName: "arrow.up").font(.headline).foregroundStyle(.white)
                        .frame(width: 48, height: 48).background(canSend ? Theme.accent : Theme.secondary.opacity(0.4), in: Circle())
                }
                .accessibilityLabel("Senden")
                .disabled(!canSend)
            }
            .padding(.horizontal, 16)
        }
        .padding(.vertical, 10)
        .background(Theme.background)
    }

    /// iOS schreibt nach dem Leeren manchmal noch den laufenden Wortvorschlag bzw. die
    /// Autokorrektur zurück ins Feld. Darum wird das Eingabefeld nach dem Senden komplett
    /// neu aufgebaut (neue id), damit die Tastatur keinen alten Zustand mehr hat.
    private func clearInput() {
        input = ""
        inputID = UUID()
        Task { @MainActor in
            try? await Task.sleep(for: .milliseconds(80))
            input = ""
            focused = true
        }
    }

    private var canSend: Bool { !input.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && !thinking }

    private func send(_ text: String) {
        let t = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !t.isEmpty, !thinking else { return }
        clearInput()
        withAnimation { model.chat.append(ChatMessage(role: .user, text: t)) }
        ask()
    }

    private func retry(_ failed: ChatMessage) {
        model.chat.removeAll { $0.id == failed.id }
        ask()
    }

    private func ask() {
        guard let userId = model.chat.last(where: { $0.role == .user })?.id else { return }
        thinking = true
        let history = model.chat
        Task {
            defer { thinking = false }
            do {
                let reply = try await model.service.chat(history)
                if let r = reply.reaction, !r.isEmpty, let i = model.chat.firstIndex(where: { $0.id == userId }) {
                    withAnimation(.spring(duration: 0.35, bounce: 0.5)) { model.chat[i].reaction = r }
                    UIImpactFeedbackGenerator(style: .light).impactOccurred()
                    try? await Task.sleep(for: .milliseconds(350))
                }
                withAnimation {
                    model.chat.append(ChatMessage(role: .assistant, text: reply.reply, actions: reply.actions?.map(\.summary) ?? []))
                }
                if !(reply.actions ?? []).isEmpty { await model.refresh() }
            } catch {
                withAnimation {
                    model.chat.append(ChatMessage(role: .assistant, text: "Das hat nicht geklappt: \(error.localizedDescription)", failed: true))
                }
            }
        }
    }

    private func react(_ m: ChatMessage, _ emoji: String?) {
        guard let i = model.chat.firstIndex(where: { $0.id == m.id }) else { return }
        withAnimation(.spring(duration: 0.35, bounce: 0.5)) { model.chat[i].reaction = emoji }
        if emoji != nil { UIImpactFeedbackGenerator(style: .light).impactOccurred() }
    }
}

private struct Bubble: View {
    var message: ChatMessage
    var react: (String?) -> Void
    var retry: () -> Void

    private static let emojis = ["👍", "❤️", "😂", "🔥", "🙏", "👎"]

    var body: some View {
        let mine = message.role == .user
        HStack(alignment: .bottom) {
            if mine { Spacer(minLength: 48) }
            VStack(alignment: mine ? .trailing : .leading, spacing: 4) {
                content(mine)
                    .overlay(alignment: mine ? .bottomLeading : .bottomTrailing) {
                        if let r = message.reaction {
                            Text(r).font(.system(size: 16))
                                .padding(.horizontal, 6).padding(.vertical, 3)
                                .background(Theme.card, in: Capsule())
                                .overlay(Capsule().stroke(Theme.background, lineWidth: 2))
                                .offset(x: mine ? -10 : 10, y: 14)
                                .transition(.scale.combined(with: .opacity))
                                .accessibilityLabel("Reaktion \(r)")
                        }
                    }
                    .padding(.bottom, message.reaction == nil ? 0 : 12)
                    .contextMenu {
                        if !mine && !message.failed {
                            ControlGroup {
                                ForEach(Self.emojis, id: \.self) { e in
                                    Button(e) { react(message.reaction == e ? nil : e) }
                                }
                            }
                        }
                        Button { UIPasteboard.general.string = message.text } label: { Label("Kopieren", systemImage: "doc.on.doc") }
                        if message.reaction != nil && !mine {
                            Button { react(nil) } label: { Label("Reaktion entfernen", systemImage: "xmark") }
                        }
                    }
                    .onTapGesture(count: 2) { if !mine && !message.failed { react(message.reaction == "👍" ? nil : "👍") } }
                Text(Format.time(message.date)).font(.caption2).foregroundStyle(Theme.secondary).padding(.horizontal, 6)
            }
            if !mine { Spacer(minLength: 48) }
        }
    }

    @ViewBuilder
    private func content(_ mine: Bool) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            MarkdownText(text: message.text)
            ForEach(message.actions, id: \.self) { a in
                Label(a, systemImage: "checkmark.circle.fill")
                    .font(.footnote.weight(.medium))
                    .padding(8).frame(maxWidth: .infinity, alignment: .leading)
                    .background(Theme.background, in: RoundedRectangle(cornerRadius: 12))
                    .foregroundStyle(Theme.text)
            }
            if message.failed {
                Button("Nochmal versuchen", action: retry).font(.footnote.weight(.semibold))
            }
        }
        .font(.subheadline)
        .padding(.horizontal, 14).padding(.vertical, 10)
        .background(mine ? Theme.accent : (message.failed ? Theme.accentSoft : Theme.card), in: RoundedRectangle(cornerRadius: 18))
        .foregroundStyle(mine ? .white : Theme.text)
        .tint(mine ? .white : Theme.accent)
    }
}

/// Zeigt das Markdown der KI an: Absätze, **fett**, *kursiv*, Listen und Überschriften.
struct MarkdownText: View {
    var text: String
    var selectable = true
    /// Nur die ersten n Abschnitte zeigen (z. B. als Kurzfassung).
    var maxBlocks: Int? = nil

    /// Anzahl der Abschnitte, um zu wissen, ob es mehr als die Kurzfassung gibt.
    static func blockCount(_ text: String) -> Int { MarkdownText(text: text).blocks.count }

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            ForEach(Array(blocks.prefix(maxBlocks ?? .max).enumerated()), id: \.offset) { _, b in
                switch b {
                case .heading(let s):
                    inline(s).font(.subheadline.weight(.bold))
                case .bullet(let s, let marker):
                    HStack(alignment: .firstTextBaseline, spacing: 6) {
                        Text(marker).monospacedDigit()
                        inline(s).frame(maxWidth: .infinity, alignment: .leading)
                    }
                case .paragraph(let s):
                    inline(s)
                case .table(let rows):
                    table(rows)
                }
            }
        }
        .fixedSize(horizontal: false, vertical: true)
        .modifier(Selectable(on: selectable))
    }

    private struct Selectable: ViewModifier {
        var on: Bool
        func body(content: Content) -> some View {
            if on { content.textSelection(.enabled) } else { content }
        }
    }

    private enum Block { case heading(String), bullet(String, String), paragraph(String), table([[String]]) }

    private var blocks: [Block] {
        var out: [Block] = []
        var para: [String] = []
        var rows: [[String]] = []
        func flushTable() { if !rows.isEmpty { out.append(.table(rows)); rows = [] } }
        func flush() {
            flushTable()
            if !para.isEmpty { out.append(.paragraph(para.joined(separator: "\n"))); para = [] }
        }
        for raw in text.components(separatedBy: "\n") {
            let line = raw.trimmingCharacters(in: .whitespaces)
            if line.hasPrefix("|") {
                if !para.isEmpty { out.append(.paragraph(para.joined(separator: "\n"))); para = [] }
                var cells = line.split(separator: "|", omittingEmptySubsequences: false)
                    .map { $0.trimmingCharacters(in: .whitespaces) }
                if cells.first == "" { cells.removeFirst() }
                if cells.last == "" { cells.removeLast() }
                // Trennzeile |---|:--:| auslassen
                let isRule = !cells.isEmpty && cells.allSatisfy { !$0.isEmpty && $0.allSatisfy { "-:".contains($0) } }
                if !isRule { rows.append(cells) }
                continue
            }
            flushTable()
            if line.isEmpty { flush(); continue }
            if line.hasPrefix("#") {
                flush(); out.append(.heading(line.drop(while: { $0 == "#" }).trimmingCharacters(in: .whitespaces)))
            } else if line.hasPrefix("- ") || line.hasPrefix("* ") || line.hasPrefix("• ") {
                flush(); out.append(.bullet(String(line.dropFirst(2)), "•"))
            } else if let dot = line.firstIndex(of: "."), line[..<dot].allSatisfy(\.isNumber), !line[..<dot].isEmpty,
                      line[line.index(after: dot)...].hasPrefix(" ") {
                flush(); out.append(.bullet(String(line[line.index(dot, offsetBy: 2)...]), String(line[...dot])))
            } else {
                para.append(line)
            }
        }
        flush()
        return out
    }

    private func table(_ rows: [[String]]) -> some View {
        let columns = rows.map(\.count).max() ?? 0
        return ScrollView(.horizontal, showsIndicators: false) {
            Grid(alignment: .leading, horizontalSpacing: 12, verticalSpacing: 6) {
                ForEach(Array(rows.enumerated()), id: \.offset) { i, row in
                    GridRow {
                        ForEach(0..<columns, id: \.self) { c in
                            inline(c < row.count ? row[c] : "")
                                .fontWeight(i == 0 ? .semibold : .regular)
                                .frame(maxWidth: c == columns - 1 ? 220 : nil, alignment: .leading)
                                .fixedSize(horizontal: c != columns - 1, vertical: true)
                        }
                    }
                    if i == 0 && rows.count > 1 {
                        Divider().opacity(0.4).gridCellUnsizedAxes(.horizontal)
                    }
                }
            }
            .font(.footnote)
            .padding(.vertical, 2)
        }
    }

    private func inline(_ s: String) -> Text {
        let opts = AttributedString.MarkdownParsingOptions(interpretedSyntax: .inlineOnlyPreservingWhitespace)
        if let a = try? AttributedString(markdown: s, options: opts) { return Text(a) }
        return Text(s)
    }
}

private struct TypingIndicator: View {
    @State private var phase = 0

    var body: some View {
        HStack(spacing: 5) {
            ForEach(0..<3) { i in
                Circle().fill(Theme.secondary).frame(width: 7, height: 7)
                    .opacity(phase == i ? 1 : 0.35)
            }
        }
        .padding(.horizontal, 16).padding(.vertical, 14)
        .background(Theme.card, in: RoundedRectangle(cornerRadius: 18))
        .accessibilityLabel("KI denkt nach")
        .task {
            while !Task.isCancelled {
                try? await Task.sleep(for: .milliseconds(350))
                withAnimation(.easeInOut(duration: 0.2)) { phase = (phase + 1) % 3 }
            }
        }
    }
}
