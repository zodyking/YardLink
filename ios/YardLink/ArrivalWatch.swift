import CoreLocation
import Foundation
import UIKit
import UserNotifications

/// Start Trip and Arrive, on their own.
///
/// While a trip is live the phone watches two circles: the pickup it is
/// leaving and the drop-off it is headed to. Leaving the pickup's circle once
/// the pickup is done starts the trip; settling inside the drop-off's circle
/// records the arrival, stamped when the driver pulled in. Region monitoring
/// wakes the app for both even when it has been closed. The Start Trip and
/// Arrive buttons stay for a site the phone can't place.
@MainActor
final class ArrivalWatch: NSObject, ObservableObject {
    static let shared = ArrivalWatch()

    /// Bumped when the phone moved the trip on, so Home reloads.
    @Published private(set) var tripChanges = 0

    private let manager = CLLocationManager()
    /// The drop-off: arrival, the distance left, and the spoken prompts.
    private var watching: WatchedSite?
    /// The pickup, while the trip still waits to be started.
    private var leaving: WatchedSite?
    /// What the live trip still needs from the phone.
    private var pending: Pending?
    private var reporting = false
    /// Sites found from their address because nobody pinned them, kept so the
    /// phone asks the geocoder once per site and not once per fix.
    private var found: [String: WatchedSite] = [:]
    /// When the phone first read inside the drop-off on this approach.
    private var insideSince: Date?
    /// The last fix, so a region callback knows whether fixes are flowing.
    private var lastFixAt: Date?
    /// The last arrival sent, so a server that said "not yet" isn't asked on every fix.
    private var lastArrivalTry: Date?
    /// Sites already announced, so each prompt is spoken once per trip.
    private var spokenApproach: String?
    private var spokenArrival: String?

    /// How far out the driver hears that the stop is near: about a mile.
    private let approachMeters: Double = 1_600
    /// Inside this long (or crawling) counts as pulled in, not passing by.
    private let settleSeconds: TimeInterval = 20
    private let crawlMetersPerSecond: Double = 3

    private let arrivalRegion = "yardlink.arrival"
    private let departureRegion = "yardlink.departure"

    struct WatchedSite: Equatable {
        let locationId: String
        let name: String
        let latitude: Double
        let longitude: Double
        let radiusMeters: Double

        var circle: Double { max(80, min(radiusMeters, 2_000)) }

        func distance(latitude: Double, longitude: Double) -> Double {
            CLLocation(latitude: latitude, longitude: longitude)
                .distance(from: CLLocation(latitude: self.latitude, longitude: self.longitude))
        }
    }

    /// The live trip's open steps. Kept on disk so a crossing that wakes a
    /// closed app still knows which trip to start.
    struct Pending: Codable, Equatable {
        let tripId: String
        var needsDeparture: Bool
        var needsArrival: Bool
        /// Starts and ends at the same place: arrive only after leaving.
        let roundTrip: Bool
        /// One idempotency key per trip, so a retried start is recorded once.
        let departureKey: String

        private static let key = "yardlink.pendingTrip"

        static func load() -> Pending? {
            guard let data = UserDefaults.standard.data(forKey: key) else { return nil }
            return try? JSONDecoder().decode(Pending.self, from: data)
        }

        static func save(_ pending: Pending?) {
            if let pending, let data = try? JSONEncoder().encode(pending) {
                UserDefaults.standard.set(data, forKey: key)
            } else {
                UserDefaults.standard.removeObject(forKey: key)
            }
        }
    }

    private override init() {
        super.init()
        manager.delegate = self
        manager.desiredAccuracy = kCLLocationAccuracyHundredMeters
        manager.pausesLocationUpdatesAutomatically = true
        pending = Pending.load()
    }

    /// Ready before iOS hands over a crossing it woke the app for.
    func resume() {}

    /// Ask for the permission that lets a crossing wake the app. Called once
    /// the driver is on a trip, so the question has an obvious reason.
    func requestAlwaysIfNeeded() {
        switch manager.authorizationStatus {
        case .notDetermined:
            manager.requestWhenInUseAuthorization()
        case .authorizedWhenInUse:
            manager.requestAlwaysAuthorization()
        default:
            break
        }
    }

    /// Follow the live trip, or stop when there is none.
    func watch(_ active: HomePayload.Active?) {
        guard let active, active.trip.isLive else {
            setPending(nil)
            watchLeaving(nil)
            watchArriving(nil)
            return
        }
        let trip = active.trip
        let roundTrip = active.origin?.id != nil && active.origin?.id == active.destination?.id
        let previous = pending?.tripId == trip.id ? pending : nil
        let next = Pending(
            tripId: trip.id,
            // The pickup must be done; leaving mid-pickup is not starting the trip.
            needsDeparture: trip.status != "PICKUP_IN_PROGRESS" && trip.dispatchedAt == nil && trip.arrivedAt == nil
                && (previous?.needsDeparture ?? true),
            needsArrival: trip.arrivedAt == nil && active.destination?.id != nil
                && (previous?.needsArrival ?? true),
            roundTrip: roundTrip,
            departureKey: previous?.departureKey ?? UUID().uuidString
        )
        setPending(next)
        resolve(next.needsDeparture ? active.origin : nil) { [weak self] site in self?.watchLeaving(site) }
        resolve(active.destination) { [weak self] site in self?.watchArriving(site) }
    }

    private func setPending(_ next: Pending?) {
        if next?.tripId != pending?.tripId {
            insideSince = nil
            lastArrivalTry = nil
        }
        pending = next
        Pending.save(next)
    }

    /// A pinned site as it stands; one without a pin looked up from its
    /// address on the Yard Link server, so the phone asks nobody else.
    private func resolve(_ place: NamedPlace?, then use: @escaping (WatchedSite?) -> Void) {
        guard let place else { return use(nil) }
        if let pinned = place.arrivalCircle { return use(pinned) }
        guard let id = place.id, let address = place.postalAddress else { return use(nil) }
        if let already = found[id] { return use(already) }
        Task { [weak self] in
            guard let api = SharedStore.serverURL.map({ APIClient(baseURL: $0) }),
                  let reply: GeocodeSearchReply = try? await api.get("/api/geocode/search", query: ["q": address, "limit": "1"]),
                  let point = reply.results.first else { return }
            let site = WatchedSite(
                locationId: id,
                name: place.name ?? "this stop",
                latitude: point.latitude,
                longitude: point.longitude,
                radiusMeters: Double(place.arrivalRadiusM ?? 180)
            )
            await MainActor.run {
                guard let self else { return }
                self.found[id] = site
                use(site)
            }
        }
    }

    private func stopMonitoring(_ identifier: String) {
        for region in manager.monitoredRegions where region.identifier == identifier {
            manager.stopMonitoring(for: region)
        }
    }

    private func monitor(_ site: WatchedSite, identifier: String, onEntry: Bool) {
        // Region monitoring is what wakes a closed app. Where the phone cannot
        // do it, the fixes below still catch the crossing while the app runs.
        guard CLLocationManager.isMonitoringAvailable(for: CLCircularRegion.self) else { return }
        let region = CLCircularRegion(
            center: CLLocationCoordinate2D(latitude: site.latitude, longitude: site.longitude),
            radius: site.circle,
            identifier: identifier
        )
        region.notifyOnEntry = onEntry
        region.notifyOnExit = !onEntry
        manager.startMonitoring(for: region)
    }

    /// Watch the pickup's circle until the trip starts.
    private func watchLeaving(_ site: WatchedSite?) {
        if site == leaving { return }
        stopMonitoring(departureRegion)
        leaving = site
        guard let site else { return }
        monitor(site, identifier: departureRegion, onEntry: false)
        startIfWatching()
    }

    /// Watch the drop-off's circle, or stop watching.
    private func watchArriving(_ site: WatchedSite?) {
        if site == watching { return }
        stopMonitoring(arrivalRegion)
        watching = site
        insideSince = nil
        spokenApproach = nil
        spokenArrival = nil
        if let site {
            monitor(site, identifier: arrivalRegion, onEntry: true)
            // A driver already parked inside the circle never crosses it.
            manager.requestState(for: CLCircularRegion(
                center: CLLocationCoordinate2D(latitude: site.latitude, longitude: site.longitude),
                radius: site.circle,
                identifier: arrivalRegion
            ))
        }
        startIfWatching()
    }

    private func startIfWatching() {
        if watching == nil && leaving == nil {
            stopTracking()
        } else {
            requestAlwaysIfNeeded()
            startTracking()
        }
    }

    /// Follow the phone along the drive, so the Lock Screen and Dynamic Island can
    /// show the distance left. A fix every 20 m — tight enough that the last
    /// stretch into a yard, where the distance left is smallest and matters
    /// most, still gets updates instead of going quiet.
    private func startTracking() {
        manager.activityType = .automotiveNavigation
        manager.desiredAccuracy = kCLLocationAccuracyNearestTenMeters
        manager.distanceFilter = 20
        // A paused feed never resumes on its own, which would freeze the
        // distance on the Lock Screen at whatever it last read.
        manager.pausesLocationUpdatesAutomatically = false
        manager.allowsBackgroundLocationUpdates = true
        manager.showsBackgroundLocationIndicator = true
        manager.startUpdatingLocation()
    }

    private func stopTracking() {
        manager.desiredAccuracy = kCLLocationAccuracyHundredMeters
        manager.pausesLocationUpdatesAutomatically = true
        manager.stopUpdatingLocation()
        manager.allowsBackgroundLocationUpdates = false
    }

    fileprivate func moved(latitude: Double, longitude: Double, speed: Double, accuracy: Double) {
        lastFixAt = Date()
        let fix = GpsFix(latitude: latitude, longitude: longitude, accuracyMeters: accuracy)

        // Out past the pickup's circle, with room for GPS wobble: under way.
        if let site = leaving, pending?.needsDeparture == true,
           site.distance(latitude: latitude, longitude: longitude) > site.circle * 1.25 + 50 {
            Task { await reportDeparture(fix: fix, at: Date()) }
        }

        guard let site = watching else { return }
        TripActivityCenter.moved(latitude: latitude, longitude: longitude, speed: speed, site: site)

        let gap = site.distance(latitude: latitude, longitude: longitude)
        if gap <= approachMeters, gap > site.circle, spokenApproach != site.locationId {
            spokenApproach = site.locationId
            Voice.shared.say(Voice.approaching(site.name))
        }
        guard gap <= site.circle else {
            if gap > site.circle * 1.5 { insideSince = nil }
            return
        }
        // Inside: pulled in once it has stayed inside a while or is crawling,
        // so driving past a terminal on the highway doesn't arrive.
        let since = insideSince ?? Date()
        insideSince = since
        if Date().timeIntervalSince(since) >= settleSeconds || speed < crawlMetersPerSecond {
            Task { await reportArrival(fix: fix, at: since) }
        }
    }

    /// Say once that the driver is pulling into the watched site.
    fileprivate func announceArrival() {
        guard let site = watching, spokenArrival != site.locationId else { return }
        spokenArrival = site.locationId
        // Nearing was implied by arriving; don't say it after.
        spokenApproach = site.locationId
        Voice.shared.say(Voice.arriving(site.name))
    }

    /// The signed-in server, even when iOS woke a closed app for a crossing
    /// before the app's own model is up.
    private var api: APIClient? {
        if let api = AppModel.current?.api { return api }
        return SharedStore.serverURL.map { APIClient(baseURL: $0) }
    }

    /// A region callback acts on its own only when fixes aren't flowing (the
    /// app was asleep or closed); otherwise the fixes decide.
    fileprivate var fixesFlowing: Bool {
        guard let lastFixAt else { return false }
        return Date().timeIntervalSince(lastFixAt) < 60
    }

    /// The driver answered the permission card: ask for the rest, and arm the
    /// watches that could not start without it.
    fileprivate func authorizationChanged() {
        requestAlwaysIfNeeded()
        let arriving = watching, departing = leaving
        watching = nil
        leaving = nil
        watchLeaving(departing)
        watchArriving(arriving)
    }

    /// Left the pickup: start the trip, stamped when the phone saw it leave.
    fileprivate func reportDeparture(fix: GpsFix?, at: Date) async {
        guard !reporting, var open = pending ?? Pending.load(), open.needsDeparture,
              let api else { return }
        reporting = true
        defer { reporting = false }
        struct Start: Encodable {
            let eventId: String
            let gps: GpsFix?
            let automatic = true
            let at: String
        }
        var position = fix
        if position == nil { position = await LocationFix.shared.current() }
        do {
            let _: OkResult = try await api.post("/api/trips/\(open.tripId)/dispatch", body: Start(
                eventId: open.departureKey,
                gps: position,
                at: ISO8601DateFormatter().string(from: at)
            ))
        } catch let error as APIError where error.status == 409 || error.status == 404 {
            // The trip moved on without this (finished, cancelled, pickup reopened).
        } catch {
            return
        }
        open.needsDeparture = false
        setPending(open)
        watchLeaving(nil)
        tripChanges += 1
    }

    /// Pulled into the drop-off: the server records the arrival.
    fileprivate func reportArrival(fix: GpsFix?, at: Date) async {
        guard !reporting, let open = pending ?? Pending.load(), open.needsArrival,
              !(open.roundTrip && open.needsDeparture),
              Date().timeIntervalSince(lastArrivalTry ?? .distantPast) > 60,
              let api else { return }
        lastArrivalTry = Date()
        reporting = true
        defer { reporting = false }

        var position = fix
        if position == nil { position = await LocationFix.shared.current() }
        guard let position else { return }
        struct Crossing: Encodable {
            let latitude: Double
            let longitude: Double
            let accuracyMeters: Double?
            let at: String
        }
        guard let answer: ArrivalAnswer = try? await api.post("/api/arrivals", body: Crossing(
            latitude: position.latitude,
            longitude: position.longitude,
            accuracyMeters: position.accuracyMeters,
            at: ISO8601DateFormatter().string(from: at)
        )) else { return }
        guard answer.arrived else { return }
        var done = open
        done.needsArrival = false
        done.needsDeparture = false
        setPending(done)
        watchLeaving(nil)
        announceArrival()
        tripChanges += 1
        await notifyArrived(answer.locationName ?? watching?.name ?? "the drop-off", at: at)
    }

    /// A quiet note that the arrival was recorded, for a phone in a pocket.
    private func notifyArrived(_ place: String, at: Date) async {
        let center = UNUserNotificationCenter.current()
        let settings = await center.notificationSettings()
        guard settings.authorizationStatus == .authorized || settings.authorizationStatus == .provisional else { return }
        let content = UNMutableNotificationContent()
        content.title = "Arrived at \(place)"
        content.body = "Recorded at \(at.formatted(date: .omitted, time: .shortened)). Drop off when you're ready."
        content.userInfo = ["screen": "home"]
        try? await center.add(UNNotificationRequest(identifier: "arrived-\(place)-\(at.timeIntervalSince1970)", content: content, trigger: nil))
    }
}

extension ArrivalWatch: CLLocationManagerDelegate {
    nonisolated func locationManagerDidChangeAuthorization(_ manager: CLLocationManager) {
        Task { @MainActor in ArrivalWatch.shared.authorizationChanged() }
    }

    nonisolated func locationManager(_ manager: CLLocationManager, didEnterRegion region: CLRegion) {
        // The time card's site circles belong to SiteWatch.
        guard region.identifier == "yardlink.arrival" else { return }
        Task { @MainActor in
            let watch = ArrivalWatch.shared
            watch.announceArrival()
            if !watch.fixesFlowing { await watch.reportArrival(fix: nil, at: Date()) }
        }
    }

    nonisolated func locationManager(_ manager: CLLocationManager, didExitRegion region: CLRegion) {
        guard region.identifier == "yardlink.departure" else { return }
        Task { @MainActor in
            let watch = ArrivalWatch.shared
            if !watch.fixesFlowing { await watch.reportDeparture(fix: nil, at: Date()) }
        }
    }

    nonisolated func locationManager(_ manager: CLLocationManager, didUpdateLocations locations: [CLLocation]) {
        guard let last = locations.last, last.horizontalAccuracy >= 0 else { return }
        let latitude = last.coordinate.latitude
        let longitude = last.coordinate.longitude
        let speed = last.speed >= 0 ? last.speed : 0
        let accuracy = last.horizontalAccuracy
        Task { @MainActor in
            ArrivalWatch.shared.moved(latitude: latitude, longitude: longitude, speed: speed, accuracy: accuracy)
        }
    }

    nonisolated func locationManager(
        _ manager: CLLocationManager,
        didDetermineState state: CLRegionState,
        for region: CLRegion
    ) {
        guard state == .inside, region.identifier == "yardlink.arrival" else { return }
        Task { @MainActor in
            let watch = ArrivalWatch.shared
            if !watch.fixesFlowing { await watch.reportArrival(fix: nil, at: Date()) }
        }
    }
}

private struct ArrivalAnswer: Decodable {
    let arrived: Bool
    let locationName: String?
}
