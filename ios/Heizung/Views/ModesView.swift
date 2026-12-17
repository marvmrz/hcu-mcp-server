import SwiftUI

struct ModesView: View {
    @Environment(AppModel.self) private var model
    @State private var vacationUntil = Calendar.current.date(byAdding: .day, value: 7, to: .now) ?? .now
    @State private var vacationTemp = 17.0
    @State private var showVacation = false

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    Text("Modi gelten für die ganze Wohnung. Der Heizplan im Server ist der Grundplan, die KI passt ihn an.")
                        .font(.subheadline).foregroundStyle(Theme.secondary)
                    ErrorBanner()

                    if let home = model.home {
                        VStack(spacing: 0) {
                            toggleRow(title: "Eco", detail: "Alle Räume auf \(Format.temp(home.eco.temperature)) °C, KI pausiert", isOn: home.eco.active) { on in
                                Task { await model.perform { try await model.service.setEco(on) } }
                            }
                            Divider().overlay(Theme.line)
                            toggleRow(title: "Urlaub",
                                      detail: home.vacation.active ? "bis \(Format.day(home.vacation.until)), 12 Uhr" : "Zeitraum und Temperatur festlegen",
                                      isOn: home.vacation.active) { on in
                                if on { showVacation = true } else {
                                    Task { await model.perform { try await model.service.setVacation(active: false, until: nil, temperature: nil) } }
                                }
                            }
                        }
                        .padding(.horizontal, 16)
                        .background(Theme.card, in: RoundedRectangle(cornerRadius: 18))

                        NavigationLink { DisplayScheduleView() } label: {
                            HStack {
                                VStack(alignment: .leading, spacing: 2) {
                                    Text("Display-Licht").font(.headline).foregroundStyle(Theme.text)
                                    Text("Thermostat-Displays nachts aus").font(.footnote).foregroundStyle(Theme.secondary)
                                }
                                Spacer()
                                Image(systemName: "chevron.right").font(.footnote.weight(.semibold)).foregroundStyle(Theme.secondary)
                            }
                            .card(padding: 16)
                        }

                        if home.vacation.active {
                            Text("Die KI heizt am Rückreisetag rechtzeitig wieder hoch.")
                                .font(.footnote).foregroundStyle(Theme.cool)
                                .padding(12).frame(maxWidth: .infinity, alignment: .leading)
                                .background(Theme.coolSoft, in: RoundedRectangle(cornerRadius: 14))
                        }
                    }
                }
                .padding(20)
            }
            .refreshable { await model.refresh() }
            .screen("Modi")
            .sheet(isPresented: $showVacation) { vacationSheet }
        }
    }

    private func toggleRow(title: String, detail: String, isOn: Bool, set: @escaping (Bool) -> Void) -> some View {
        Toggle(isOn: Binding(get: { isOn }, set: set)) {
            VStack(alignment: .leading, spacing: 2) {
                Text(title).font(.headline)
                Text(detail).font(.footnote).foregroundStyle(Theme.secondary)
            }
        }
        .tint(Theme.cool)
        .padding(.vertical, 12)
    }

    private var vacationSheet: some View {
        NavigationStack {
            Form {
                DatePicker("Zurück am", selection: $vacationUntil, in: Date.now..., displayedComponents: .date)
                Stepper("Temperatur \(Format.temp(vacationTemp)) °C", value: $vacationTemp, in: 12...20, step: 0.5)
            }
            .navigationTitle("Urlaub")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Abbrechen") { showVacation = false } }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Einschalten") {
                        showVacation = false
                        let until = vacationUntil, temp = vacationTemp
                        Task { await model.perform { try await model.service.setVacation(active: true, until: until, temperature: temp) } }
                    }
                }
            }
        }
        .presentationDetents([.medium])
    }
}
