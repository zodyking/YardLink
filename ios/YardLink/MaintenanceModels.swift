import Foundation
import SwiftUI
import UIKit

// MARK: - Catalog (from GET /api/maintenance/catalog)

/// Every part of the truck the driver can inspect. The server owns the list;
/// the phone only draws it, so a part added on the server shows up here
/// without an app update.
struct MaintenanceCatalog: Decodable {
    let version: Int
    let zones: [Zone]
    let positionSets: [String: [String]]
    let severities: [Choice]
    let inspectionTypes: [Choice]
    let itemCount: Int
    let defectCount: Int

    struct Choice: Decodable, Identifiable, Hashable {
        let id: String
        let label: String
        let detail: String?
    }

    struct Zone: Decodable, Identifiable, Hashable {
        let id: String
        let unit: String
        let label: String
        let summary: String
        let symbol: String
        let items: [Item]
    }

    struct Item: Decodable, Identifiable, Hashable {
        let id: String
        let label: String
        let detail: String?
        let positions: String?
        let defects: [DefectPreset]
    }

    struct DefectPreset: Decodable, Hashable, Identifiable {
        let label: String
        let severity: MaintenanceSeverity
        var id: String { label }
    }

    func zone(_ id: String) -> Zone? { zones.first { $0.id == id } }

    func positions(for item: Item) -> [String] {
        guard let key = item.positions else { return [] }
        return positionSets[key] ?? []
    }
}

enum MaintenanceSeverity: String, Codable, CaseIterable, Identifiable {
    case minor = "MINOR"
    case major = "MAJOR"
    case oos = "OOS"

    var id: String { rawValue }

    var label: String {
        switch self {
        case .minor: return "Minor"
        case .major: return "Needs repair"
        case .oos: return "Out of service"
        }
    }

    var detail: String {
        switch self {
        case .minor: return "Safe to run. Fix at the next service."
        case .major: return "Fix before the next dispatch."
        case .oos: return "Do not operate until repaired."
        }
    }

    var color: Color {
        switch self {
        case .minor: return Color(red: 0xC8 / 255, green: 0x93 / 255, blue: 0x10 / 255)
        case .major: return Brand.warn
        case .oos: return Brand.danger
        }
    }

    var symbol: String {
        switch self {
        case .minor: return "exclamationmark.circle.fill"
        case .major: return "exclamationmark.triangle.fill"
        case .oos: return "xmark.octagon.fill"
        }
    }

    var rank: Int {
        switch self {
        case .minor: return 0
        case .major: return 1
        case .oos: return 2
        }
    }
}

enum InspectionKind: String, Codable, CaseIterable, Identifiable {
    case preTrip = "PRE_TRIP"
    case postTrip = "POST_TRIP"
    case enRoute = "EN_ROUTE"

    var id: String { rawValue }

    var label: String {
        switch self {
        case .preTrip: return "Pre-trip"
        case .postTrip: return "Post-trip"
        case .enRoute: return "En route"
        }
    }
}

/// Where a ticket stands, from the server's rollup of its defects.
enum TicketState: String, Decodable {
    case noDefects = "NO_DEFECTS"
    case open = "OPEN"
    case inRepair = "IN_REPAIR"
    case awaitingCheck = "AWAITING_CHECK"
    case closed = "CLOSED"

    var color: Color {
        switch self {
        case .noDefects, .closed: return Brand.ok
        case .open: return Brand.danger
        case .inRepair: return Brand.warn
        case .awaitingCheck: return Brand.linkBlue
        }
    }

    var symbol: String {
        switch self {
        case .noDefects: return "checkmark.seal.fill"
        case .open: return "wrench.adjustable.fill"
        case .inRepair: return "gearshape.2.fill"
        case .awaitingCheck: return "hand.raised.fill"
        case .closed: return "checkmark.circle.fill"
        }
    }
}

enum DefectState: String, Decodable {
    case open = "OPEN"
    case inRepair = "IN_REPAIR"
    case repaired = "REPAIRED"
    case verified = "VERIFIED"

    var color: Color {
        switch self {
        case .open: return Brand.danger
        case .inRepair: return Brand.warn
        case .repaired: return Brand.linkBlue
        case .verified: return Brand.ok
        }
    }

    var symbol: String {
        switch self {
        case .open: return "wrench.adjustable"
        case .inRepair: return "gearshape.2"
        case .repaired: return "eye"
        case .verified: return "checkmark.circle.fill"
        }
    }
}

// MARK: - Tickets

struct MaintenanceSummary: Decodable, Identifiable, Hashable {
    let id: String
    let number: String
    let inspectionType: String
    let inspectionTypeLabel: String
    let inspectedAt: Date
    let driverName: String
    let tractorNumber: String?
    let chassisNumber: String?
    let containerNumber: String?
    let status: String
    let statusLabel: String
    let active: Bool
    let safeToOperate: Bool
    let defectCount: Int
    let openCount: Int
    let awaitingCheckCount: Int
    let oosCount: Int
    let worstSeverity: MaintenanceSeverity?
    let coverPhotoId: String?
    let updatedAt: Date

    var state: TicketState { TicketState(rawValue: status) ?? .open }

    var unitsLine: String {
        let parts = [
            tractorNumber.map { "Tractor \($0)" },
            chassisNumber.map { "Chassis \($0)" },
            containerNumber.map { "Box \($0)" },
        ].compactMap { $0 }
        return parts.isEmpty ? "No unit numbers" : parts.joined(separator: " · ")
    }
}

struct MaintenanceDefaults: Decodable {
    let tractorNumber: String?
    let lastOdometer: Int?
    let chassisNumber: String?
    let containerNumber: String?
    let signatureName: String
}

struct MaintenanceList: Decodable {
    let reports: [MaintenanceSummary]
    let defaults: MaintenanceDefaults?
    let counts: Counts

    struct Counts: Decodable {
        let active: Int
        let awaitingCheck: Int
        let outOfService: Int
    }
}

struct MaintenanceDetail: Decodable {
    let report: Report
    let defects: [Defect]
    let updates: [Update]
    let reportPhotoIds: [String]
    let smsText: String

    struct Report: Decodable {
        let id: String
        let number: String
        let inspectionTypeLabel: String
        let inspectedAt: Date
        let driverName: String
        let tractorNumber: String?
        let chassisNumber: String?
        let containerNumber: String?
        let status: String
        let statusLabel: String
        let active: Bool
        let safeToOperate: Bool
        let defectCount: Int
        let openCount: Int
        let awaitingCheckCount: Int
        let oosCount: Int
        let odometer: Int?
        let locationText: String?
        let zonesChecked: [String]
        let signatureName: String
        let certifiedAt: Date
        let notes: String?
        let closedAt: Date?

        var state: TicketState { TicketState(rawValue: status) ?? .open }
    }

    struct Defect: Decodable, Identifiable {
        let id: String
        let number: Int
        let unit: String
        let zoneId: String
        let itemId: String
        let zoneLabel: String
        let itemLabel: String
        let position: String?
        let defect: String
        let severity: MaintenanceSeverity
        let severityLabel: String
        let notes: String?
        let status: String
        let statusLabel: String
        let reopenCount: Int
        let repairedAt: Date?
        let verifiedAt: Date?
        let photoIds: [String]
        let reportedPhotoIds: [String]
        let actions: [Action]

        var state: DefectState { DefectState(rawValue: status) ?? .open }
        var title: String { [itemLabel, position].compactMap { $0 }.joined(separator: " · ") }
    }

    struct Action: Decodable, Hashable, Identifiable {
        let id: String
        let label: String
    }

    struct Update: Decodable, Identifiable {
        let id: String
        let defectId: String?
        let defectNumber: Int?
        let action: String
        let actionLabel: String
        let note: String?
        let actorName: String
        let actorRole: String
        let createdAt: Date
        let photoIds: [String]
    }
}

struct MaintenancePhotoEnvelope: Decodable {
    let id: String
}

// MARK: - The inspection being filled in

/// One defect the driver found, before it is sent.
struct DraftDefect: Identifiable, Equatable {
    let id = UUID()
    var zoneId: String
    var itemId: String
    var itemLabel: String
    var zoneLabel: String
    var position: String?
    var defect: String
    var severity: MaintenanceSeverity
    var notes: String
    var photos: [DraftPhoto]

    static func == (a: DraftDefect, b: DraftDefect) -> Bool { a.id == b.id && a.photos == b.photos && a.defect == b.defect && a.severity == b.severity && a.position == b.position && a.notes == b.notes }
}

/// A photo taken on the phone. `PhotoUploader` sends it as soon as it is
/// taken, so the report itself stays small and a weak signal never loses
/// the whole thing.
struct DraftPhoto: Identifiable, Equatable {
    let id = UUID()
    let image: UIImage

    static func == (a: DraftPhoto, b: DraftPhoto) -> Bool { a.id == b.id }
}

/// Uploads photos in the background while the driver keeps working, and
/// answers the server ids once every one is in.
@MainActor
final class PhotoUploader: ObservableObject {
    enum State: Equatable {
        case uploading
        case done(String)
        case failed(String)
    }

    @Published private(set) var states: [UUID: State] = [:]
    private var images: [UUID: UIImage] = [:]

    var isBusy: Bool { states.values.contains(.uploading) }
    var hasFailures: Bool { states.values.contains { if case .failed = $0 { return true } else { return false } } }

    func state(_ photo: DraftPhoto) -> State? { states[photo.id] }

    func start(_ photo: DraftPhoto, api: APIClient?) {
        images[photo.id] = photo.image
        guard let api else {
            states[photo.id] = .failed("Not connected.")
            return
        }
        states[photo.id] = .uploading
        Task {
            do {
                let id = try await MaintenanceAPI.upload(photo.image, api: api)
                states[photo.id] = .done(id)
            } catch {
                states[photo.id] = .failed(error.localizedDescription)
            }
        }
    }

    func retryFailed(api: APIClient?) {
        guard let api else { return }
        for (id, state) in states {
            if case .failed = state, let image = images[id] {
                states[id] = .uploading
                Task {
                    do {
                        let serverId = try await MaintenanceAPI.upload(image, api: api)
                        states[id] = .done(serverId)
                    } catch {
                        states[id] = .failed(error.localizedDescription)
                    }
                }
            }
        }
    }

    func forget(_ photo: DraftPhoto) {
        states[photo.id] = nil
        images[photo.id] = nil
    }

    /// Server ids for these photos, or nil while any is still uploading or failed.
    func serverIds(_ photos: [DraftPhoto]) -> [String]? {
        var ids: [String] = []
        for photo in photos {
            guard case .done(let id) = states[photo.id] else { return nil }
            ids.append(id)
        }
        return ids
    }

    /// Wait (briefly) for uploads in flight to settle.
    func settle(timeoutSeconds: Double = 90) async {
        let deadline = Date().addingTimeInterval(timeoutSeconds)
        while isBusy && Date() < deadline {
            try? await Task.sleep(nanoseconds: 250_000_000)
        }
    }
}

/// What the phone sends to file the inspection.
struct NewMaintenanceReportBody: Encodable {
    let id: String
    let inspectionType: String
    let inspectedAt: String
    let tractorNumber: String
    let chassisNumber: String
    let containerNumber: String
    let odometer: Int?
    let locationText: String
    let latitude: Double?
    let longitude: Double?
    let zonesChecked: [String]
    let safeToOperate: Bool
    let signatureName: String
    let notes: String
    let reportPhotoIds: [String]
    let defects: [Defect]

    struct Defect: Encodable {
        let itemId: String
        let position: String?
        let defect: String
        let severity: String
        let notes: String
        let photoIds: [String]
    }
}

struct MaintenanceUpdateBody: Encodable {
    let defectId: String?
    let action: String
    let note: String
    let photoIds: [String]
}

// MARK: - Talking to the server

enum MaintenanceAPI {
    private struct PhotoBody: Encodable { let dataUrl: String }

    /// The catalog changes rarely; one copy per launch is plenty.
    @MainActor private static var cachedCatalog: MaintenanceCatalog?

    @MainActor
    static func catalog(_ api: APIClient) async throws -> MaintenanceCatalog {
        if let cachedCatalog { return cachedCatalog }
        let loaded: MaintenanceCatalog = try await api.get("/api/maintenance/catalog")
        cachedCatalog = loaded
        return loaded
    }

    static func upload(_ image: UIImage, api: APIClient) async throws -> String {
        guard let dataUrl = image.jpegDataUrl(maxDimension: 2000, quality: 0.78) else {
            throw APIError(status: 0, message: "The photo could not be prepared. Take it again.", flags: [:])
        }
        let saved: MaintenancePhotoEnvelope = try await api.post("/api/maintenance/photos", body: PhotoBody(dataUrl: dataUrl), patient: true)
        return saved.id
    }

    static func photoPath(_ id: String) -> String { "/api/maintenance/photos/\(id)" }
}

/// A photo stored on the server, loaded with the signed-in session and kept
/// in memory so scrolling back to it is instant.
struct MaintenancePhoto: View {
    @EnvironmentObject private var model: AppModel
    let photoId: String

    @State private var image: UIImage?
    @State private var failed = false

    private static let cache = NSCache<NSString, UIImage>()

    var body: some View {
        ZStack {
            Brand.mist
            if let image {
                Image(uiImage: image).resizable().scaledToFill()
            } else if failed {
                Image(systemName: "photo").foregroundColor(Brand.muted)
            } else {
                ProgressView()
            }
        }
        .task(id: photoId) {
            if let cached = Self.cache.object(forKey: photoId as NSString) {
                image = cached
                return
            }
            guard image == nil, let api = model.api else { return }
            if let data = try? await api.data(MaintenanceAPI.photoPath(photoId)), let loaded = UIImage(data: data) {
                Self.cache.setObject(loaded, forKey: photoId as NSString)
                image = loaded
            } else {
                failed = true
            }
        }
    }
}
