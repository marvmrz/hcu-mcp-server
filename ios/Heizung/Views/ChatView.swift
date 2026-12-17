import SwiftUI

struct ChatView: View {
    @Environment(AppModel.self) private var model
    @State private var messages: [ChatMessage] = []
    @State private var input = ""
    @State private var thinking = false
    @FocusState private var focused: Bool

    private let suggestions = ["Mach's im Wohnzimmer zwei Grad wärmer", "Warum ist es im Schlafzimmer so kalt?", "Wir fahren über Silvester weg"]

    var body: some View {
        ScrollViewReader { proxy in
            ScrollView {
                VStack(spacing: 10) {
                    if messages.isEmpty {
                        Text("Frag die KI oder sag ihr, was sie ändern soll. Sie hält sich an die gleichen Grenzen wie die Automatik.")
                            .font(.subheadline).foregroundStyle(Theme.secondary).padding(.vertical, 20)
                    }
                    ForEach(messages) { m in Bubble(message: m).id(m.id) }
                    if thinking {
                        HStack { ProgressView(); Text("denkt nach …").font(.footnote).foregroundStyle(Theme.secondary); Spacer() }.id("thinking")
                    }
                }
                .padding(20)
            }
            .onChange(of: messages.count) {
                withAnimation { proxy.scrollTo(messages.last?.id, anchor: .bottom) }
            }
        }
        .safeAreaInset(edge: .bottom) { composer }
        .screen("Mit der KI sprechen")
        .navigationBarTitleDisplayMode(.inline)
    }

    private var composer: some View {
        VStack(spacing: 10) {
            if messages.isEmpty {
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
            HStack(spacing: 8) {
                TextField("Sag der KI, was du möchtest …", text: $input, axis: .vertical)
                    .lineLimit(1...4)
                    .focused($focused)
                    .padding(.horizontal, 18).padding(.vertical, 12)
                    .background(Theme.card, in: RoundedRectangle(cornerRadius: 24))
                    .overlay(RoundedRectangle(cornerRadius: 24).stroke(Theme.line))
                    .submitLabel(.send)
                    .onSubmit { send(input) }
                Button { send(input) } label: {
                    Image(systemName: "arrow.up").font(.headline).foregroundStyle(.white)
                        .frame(width: 48, height: 48).background(Theme.accent, in: Circle())
                }
                .accessibilityLabel("Senden")
                .disabled(input.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || thinking)
            }
            .padding(.horizontal, 16)
        }
        .padding(.vertical, 10)
        .background(Theme.background)
    }

    private func send(_ text: String) {
        let t = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !t.isEmpty, !thinking else { return }
        input = ""
        messages.append(ChatMessage(role: .user, text: t))
        thinking = true
        let history = messages
        Task {
            defer { thinking = false }
            do {
                let reply = try await model.service.chat(history)
                messages.append(ChatMessage(role: .assistant, text: reply.reply, actions: reply.actions?.map(\.summary) ?? []))
                if !(reply.actions ?? []).isEmpty { await model.refresh() }
            } catch {
                messages.append(ChatMessage(role: .assistant, text: "Das hat nicht geklappt: \(error.localizedDescription)"))
            }
        }
    }
}

private struct Bubble: View {
    var message: ChatMessage

    var body: some View {
        let mine = message.role == .user
        HStack {
            if mine { Spacer(minLength: 40) }
            VStack(alignment: .leading, spacing: 8) {
                Text(message.text)
                ForEach(message.actions, id: \.self) { a in
                    Label(a, systemImage: "checkmark.circle.fill")
                        .font(.footnote.weight(.medium))
                        .padding(8).frame(maxWidth: .infinity, alignment: .leading)
                        .background(Theme.background, in: RoundedRectangle(cornerRadius: 12))
                        .foregroundStyle(Theme.text)
                }
            }
            .font(.subheadline)
            .padding(.horizontal, 14).padding(.vertical, 10)
            .background(mine ? Theme.accent : Theme.card, in: RoundedRectangle(cornerRadius: 18))
            .foregroundStyle(mine ? .white : Theme.text)
            if !mine { Spacer(minLength: 40) }
        }
    }
}
