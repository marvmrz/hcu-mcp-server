import Foundation
import Security

/// Gespeicherter Zugang dieses iPhones. Liegt nur im Schlüsselbund dieses Geräts
/// (nicht in iCloud) und ist nach dem ersten Entsperren lesbar, damit die
/// Anwesenheit auch im Hintergrund gemeldet werden kann. Die App selbst ist per Face ID gesperrt.
struct StoredAccess: Codable {
    var server: URL
    var clientId: String
    var refreshToken: String
    var device: String?
}

enum Keychain {
    private static let service = "dev.marvinmerz.heizung"
    private static let account = "access"

    static func load() -> StoredAccess? {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
            kSecReturnData as String: true,
            kSecMatchLimit as String: kSecMatchLimitOne,
        ]
        var out: CFTypeRef?
        guard SecItemCopyMatching(query as CFDictionary, &out) == errSecSuccess, let data = out as? Data else { return nil }
        return try? JSONDecoder().decode(StoredAccess.self, from: data)
    }

    static func save(_ access: StoredAccess) {
        guard let data = try? JSONEncoder().encode(access) else { return }
        let base: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
        ]
        let attrs: [String: Any] = [
            kSecValueData as String: data,
            kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
        ]
        if SecItemUpdate(base as CFDictionary, attrs as CFDictionary) == errSecItemNotFound {
            SecItemAdd(base.merging(attrs) { $1 } as CFDictionary, nil)
        }
    }

    static func delete() {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
        ]
        SecItemDelete(query as CFDictionary)
    }
}
