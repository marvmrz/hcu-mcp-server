import SwiftUI
import UIKit

/// Farben aus dem Entwurf, mit passenden Werten für den Dunkelmodus.
enum Theme {
    static let background = dynamic(light: 0xF5F3EE, dark: 0x141311)
    static let card = dynamic(light: 0xFFFFFF, dark: 0x24221F)
    static let text = dynamic(light: 0x1C1B19, dark: 0xF2EFE9)
    static let secondary = dynamic(light: 0x5E5A53, dark: 0xA9A398)
    static let line = dynamic(light: 0xEEEAE2, dark: 0x34312C)
    static let accent = dynamic(light: 0xC2541F, dark: 0xE07A45)
    static let accentSoft = dynamic(light: 0xFBE7DC, dark: 0x3A2418)
    static let cool = dynamic(light: 0x2B63A6, dark: 0x6FA0DC)
    static let coolSoft = dynamic(light: 0xE3ECF7, dark: 0x1B2A3D)
    static let home = dynamic(light: 0x2E7D4F, dark: 0x5DBB84)
    static let ink = dynamic(light: 0x1C1B19, dark: 0x2C2A26)
    static let inkAccent = Color(hex: 0xF2B48F)

    private static func dynamic(light: UInt32, dark: UInt32) -> Color {
        Color(UIColor { $0.userInterfaceStyle == .dark ? UIColor(hex: dark) : UIColor(hex: light) })
    }
}

extension UIColor {
    convenience init(hex: UInt32) {
        self.init(red: CGFloat((hex >> 16) & 0xFF) / 255, green: CGFloat((hex >> 8) & 0xFF) / 255, blue: CGFloat(hex & 0xFF) / 255, alpha: 1)
    }
}

extension Color {
    init(hex: UInt32) { self.init(uiColor: UIColor(hex: hex)) }
}

struct CardStyle: ViewModifier {
    var padding: CGFloat = 14
    func body(content: Content) -> some View {
        content
            .padding(padding)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(Theme.card, in: RoundedRectangle(cornerRadius: 18, style: .continuous))
    }
}

extension View {
    func card(padding: CGFloat = 14) -> some View { modifier(CardStyle(padding: padding)) }

    /// Gemeinsamer Bildschirmrahmen: heller Hintergrund, große Überschrift.
    func screen(_ title: String) -> some View {
        self
            .background(Theme.background.ignoresSafeArea())
            .navigationTitle(title)
            .toolbarBackground(Theme.background, for: .navigationBar)
    }
}

enum Format {
    static func temp(_ v: Double?) -> String {
        guard let v else { return "–" }
        return v.formatted(.number.precision(.fractionLength(1)).locale(Locale(identifier: "de_DE")))
    }

    static func time(_ d: Date?) -> String {
        guard let d else { return "–" }
        return d.formatted(.dateTime.hour().minute().locale(Locale(identifier: "de_DE")))
    }

    /// "17:02", "gestern 09:14" oder "Mi 23.12. 08:10"
    static func since(_ d: Date) -> String {
        let cal = Calendar.current
        let de = Locale(identifier: "de_DE")
        let t = d.formatted(.dateTime.hour().minute().locale(de))
        if cal.isDateInToday(d) { return t }
        if cal.isDateInYesterday(d) { return "gestern \(t)" }
        return d.formatted(.dateTime.weekday(.abbreviated).day().month(.twoDigits).hour().minute().locale(de))
    }

    static func day(_ d: Date?) -> String {
        guard let d else { return "–" }
        return d.formatted(.dateTime.day().month(.twoDigits).locale(Locale(identifier: "de_DE")))
    }

    static func relative(_ d: Date?) -> String {
        guard let d else { return "–" }
        let f = RelativeDateTimeFormatter()
        f.locale = Locale(identifier: "de_DE")
        return f.localizedString(for: d, relativeTo: .now)
    }
}
