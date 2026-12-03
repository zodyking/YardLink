import SwiftUI
import Charts
import MapKit

// MARK: - Shared look

/// Google Maps' traffic colors, so a stretch reads the same as on Google.
enum TrafficStyle {
    static func color(_ level: Int) -> Color { Color(TrafficStyle.uiColor(level)) }

    static func uiColor(_ level: Int) -> UIColor {
        switch level {
        case 2: return UIColor(red: 0xFF / 255, green: 0x8C / 255, blue: 0x00 / 255, alpha: 1)
        case 3: return UIColor(red: 0xFF / 255, green: 0x45 / 255, blue: 0x00 / 255, alpha: 1)
        case 4: return UIColor(red: 0xCC / 255, green: 0x00 / 255, blue: 0x00 / 255, alpha: 1)
        default: return UIColor(red: 0x2D / 255, green: 0xB8 / 255, blue: 0x2D / 255, alpha: 1)
        }
    }

    static func label(_ level: Int) -> String {
        switch level {
        case 2: return "Slow"
        case 3: return "Moderate"
        case 4: return "Heavy"
        default: return "Free flow"
        }
    }

    static func minutes(_ seconds: Int) -> Int { max(0, Int((Double(seconds) / 60).rounded())) }

    /// "1 h 12 min" / "38 min"
    static func duration(_ seconds: Int) -> String {
        let total = minutes(seconds)
        if total >= 60 { return "\(total / 60) h \(total % 60) min" }
        return "\(total) min"
    }

    static func miles(_ meters: Int) -> String {
        let miles = Double(meters) / 1609.344
        return miles >= 10 ? "\(Int(miles.rounded())) mi" : String(format: "%.1f mi", miles)
    }

    static func hourLabel(_ hour: Int) -> String {
        switch hour {
        case 0: return "12a"
        case 12: return "12p"
        case 1..<12: return "\(hour)a"
        default: return "\(hour - 12)p"
        }
    }
}

private struct LevelPill: View {
    let level: Int

    var body: some View {
        HStack(spacing: 5) {
            Circle().fill(TrafficStyle.color(level)).frame(width: 7, height: 7)
            Text(TrafficStyle.label(level))
        }
        .font(.caption2.weight(.bold))
        .foregroundColor(TrafficStyle.color(level))
        .padding(.horizontal, 8)
        .padding(.vertical, 4)
        .background(TrafficStyle.color(level).opacity(0.12))
        .clipShape(Capsule())
    }
}

private struct CorridorTrendBadge: View {
    let trend: BridgeCrossingTrend

    private var style: (icon: String, color: Color, label: String) {
        switch trend {
        case .improving: return ("arrow.down.right", Brand.ok, "Improving")
        case .worsening: return ("arrow.up.right", Brand.danger, "Worsening")
        case .steady: return ("arrow.right", Brand.muted, "Steady")
        }
    }

    var body: some View {
        Label(style.label, systemImage: style.icon)
            .font(.caption2.weight(.bold))
            .foregroundColor(style.color)
            .padding(.horizontal, 8)
            .padding(.vertical, 4)
            .background(style.color.opacity(0.12))
            .clipShape(Capsule())
    }
}

private struct UpdatedLabel: View {
    let date: Date
    let intervalMinutes: Int?

    var body: some View {
        HStack(spacing: 4) {
            Image(systemName: "clock.arrow.circlepath")
            Text("Updated ") + Text(date, style: .relative) + Text(" ago")
            if let intervalMinutes {
                Text("· every \(intervalMinutes) min")
            }
        }
        .font(.caption)
        .foregroundColor(Brand.muted)
    }
}

// MARK: - Map

/// One corridor's line for the map, colored stretch by stretch.
struct CorridorMapLine: Equatable {
    let id: String
    let points: [[Double]]
    let segments: [CorridorSegment]
    /// Used when there are no stretches yet (no check so far).
    let plainLevel: Int?
}

struct CorridorMapPin: Equatable {
    enum Kind: Equatable { case origin, destination, via(Int) }
    let id: String
    let latitude: Double
    let longitude: Double
    let title: String
    let kind: Kind
}

private final class ColoredPolyline: MKPolyline {
    var strokeColor: UIColor = .systemBlue
    var lineWidth: CGFloat = 5
}

private final class CorridorPinAnnotation: MKPointAnnotation {
    var kind: CorridorMapPin.Kind = .origin
}

/// MapKit view (iOS 16 has no SwiftUI polylines) on Apple's base map that draws corridor lines
/// with a white casing and Google-traffic colors, and drops pins. A long
/// press reports the coordinate, for picking points on the map.
struct CorridorMap: UIViewRepresentable {
    var lines: [CorridorMapLine]
    var pins: [CorridorMapPin] = []
    var onLongPress: ((CLLocationCoordinate2D) -> Void)?

    func makeCoordinator() -> Coordinator { Coordinator() }

    func makeUIView(context: Context) -> MKMapView {
        let map = MKMapView()
        map.delegate = context.coordinator
        map.pointOfInterestFilter = .excludingAll
        map.showsCompass = false
        map.isRotateEnabled = false
        map.isPitchEnabled = false
        // Apple's own base map: sharp on every screen. Only the picture of the
        // map comes from Apple; routes, search and traffic come from the server.
        let config = MKStandardMapConfiguration(elevationStyle: .flat, emphasisStyle: .muted)
        config.pointOfInterestFilter = .excludingAll
        config.showsTraffic = false
        map.preferredConfiguration = config
        map.showsScale = true
        let press = UILongPressGestureRecognizer(target: context.coordinator, action: #selector(Coordinator.pressed(_:)))
        press.minimumPressDuration = 0.45
        map.addGestureRecognizer(press)
        // Something sensible before the first line arrives: the NY/NJ harbor.
        map.setRegion(MKCoordinateRegion(
            center: CLLocationCoordinate2D(latitude: 40.69, longitude: -74.12),
            span: MKCoordinateSpan(latitudeDelta: 0.6, longitudeDelta: 0.6)
        ), animated: false)
        return map
    }

    func updateUIView(_ map: MKMapView, context: Context) {
        context.coordinator.onLongPress = onLongPress
        guard context.coordinator.lines != lines || context.coordinator.pins != pins else { return }
        context.coordinator.lines = lines
        context.coordinator.pins = pins

        map.removeOverlays(map.overlays.filter { $0 is ColoredPolyline })
        map.removeAnnotations(map.annotations)

        var rect = MKMapRect.null
        for line in lines {
            let coords = line.points.compactMap { pair -> CLLocationCoordinate2D? in
                guard pair.count == 2 else { return nil }
                return CLLocationCoordinate2D(latitude: pair[0], longitude: pair[1])
            }
            guard coords.count > 1 else { continue }

            let casing = ColoredPolyline(coordinates: coords, count: coords.count)
            casing.strokeColor = .white
            casing.lineWidth = 9
            map.addOverlay(casing, level: .aboveLabels)
            rect = rect.union(casing.boundingMapRect)

            if line.segments.isEmpty {
                let plain = ColoredPolyline(coordinates: coords, count: coords.count)
                plain.strokeColor = line.plainLevel.map(TrafficStyle.uiColor) ?? UIColor(Brand.linkBlue)
                map.addOverlay(plain, level: .aboveLabels)
            } else {
                // Stretches without a reading (no sensor there) stay a quiet gray.
                let base = ColoredPolyline(coordinates: coords, count: coords.count)
                base.strokeColor = UIColor(Brand.muted).withAlphaComponent(0.45)
                map.addOverlay(base, level: .aboveLabels)
                for segment in line.segments {
                    let start = max(0, min(segment.startIndex, coords.count - 1))
                    let end = max(start, min(segment.endIndex, coords.count - 1))
                    let slice = Array(coords[start...end])
                    guard slice.count > 1 else { continue }
                    let stretch = ColoredPolyline(coordinates: slice, count: slice.count)
                    stretch.strokeColor = TrafficStyle.uiColor(segment.level)
                    map.addOverlay(stretch, level: .aboveLabels)
                }
            }
        }

        for pin in pins {
            let annotation = CorridorPinAnnotation()
            annotation.coordinate = CLLocationCoordinate2D(latitude: pin.latitude, longitude: pin.longitude)
            annotation.title = pin.title
            annotation.kind = pin.kind
            map.addAnnotation(annotation)
            let point = MKMapPoint(annotation.coordinate)
            rect = rect.union(MKMapRect(x: point.x, y: point.y, width: 1, height: 1))
        }

        if !rect.isNull {
            map.setVisibleMapRect(rect, edgePadding: UIEdgeInsets(top: 36, left: 28, bottom: 36, right: 28), animated: true)
        }
    }

    final class Coordinator: NSObject, MKMapViewDelegate {
        var lines: [CorridorMapLine] = []
        var pins: [CorridorMapPin] = []
        var onLongPress: ((CLLocationCoordinate2D) -> Void)?

        @objc func pressed(_ gesture: UILongPressGestureRecognizer) {
            guard gesture.state == .began, let map = gesture.view as? MKMapView, let onLongPress else { return }
            let coordinate = map.convert(gesture.location(in: map), toCoordinateFrom: map)
            UIImpactFeedbackGenerator(style: .medium).impactOccurred()
            onLongPress(coordinate)
        }

        func mapView(_ mapView: MKMapView, rendererFor overlay: MKOverlay) -> MKOverlayRenderer {
            guard let line = overlay as? ColoredPolyline else { return MKOverlayRenderer(overlay: overlay) }
            let renderer = MKPolylineRenderer(polyline: line)
            renderer.strokeColor = line.strokeColor
            renderer.lineWidth = line.lineWidth
            renderer.lineCap = .round
            renderer.lineJoin = .round
            return renderer
        }

        func mapView(_ mapView: MKMapView, viewFor annotation: MKAnnotation) -> MKAnnotationView? {
            guard let pin = annotation as? CorridorPinAnnotation else { return nil }
            let view = MKMarkerAnnotationView(annotation: pin, reuseIdentifier: "corridor-pin")
            view.displayPriority = .required
            switch pin.kind {
            case .origin:
                view.markerTintColor = UIColor(Brand.ok)
                view.glyphText = "A"
            case .destination:
                view.markerTintColor = UIColor(Brand.danger)
                view.glyphText = "B"
            case .via(let number):
                view.markerTintColor = UIColor(Brand.muted)
                view.glyphText = "\(number)"
            }
            return view
        }
    }
}

/// A corridor map in a card, with a button that opens the same map full screen.
/// In full screen, press-and-hold still sets stops, and the hint and summary
/// float over the map so the route can be built there.
struct ExpandableCorridorMap: View {
    var lines: [CorridorMapLine]
    var pins: [CorridorMapPin] = []
    var height: CGFloat
    var hint: String?
    var summary: String?
    var onLongPress: ((CLLocationCoordinate2D) -> Void)?

    @State private var fullScreen = false

    var body: some View {
        CorridorMap(lines: lines, pins: pins, onLongPress: onLongPress)
            .frame(height: height)
            .clipShape(RoundedRectangle(cornerRadius: Brand.radius, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: Brand.radius, style: .continuous).stroke(Brand.line))
            .overlay(alignment: .topTrailing) {
                MapFloatingButton(systemImage: "arrow.up.left.and.arrow.down.right", label: "Full screen map") {
                    fullScreen = true
                }
                .padding(10)
            }
            .fullScreenCover(isPresented: $fullScreen) {
                FullScreenCorridorMap(lines: lines, pins: pins, hint: hint, summary: summary, onLongPress: onLongPress)
            }
    }
}

private struct FullScreenCorridorMap: View {
    @Environment(\.dismiss) private var dismiss
    var lines: [CorridorMapLine]
    var pins: [CorridorMapPin]
    var hint: String?
    var summary: String?
    var onLongPress: ((CLLocationCoordinate2D) -> Void)?

    var body: some View {
        CorridorMap(lines: lines, pins: pins, onLongPress: onLongPress)
            .ignoresSafeArea()
            .overlay(alignment: .topTrailing) {
                MapFloatingButton(systemImage: "xmark", label: "Close map") { dismiss() }
                    .padding(.horizontal, 16)
                    .padding(.top, 8)
            }
            .overlay(alignment: .bottom) {
                if hint != nil || summary != nil {
                    VStack(alignment: .leading, spacing: 4) {
                        if let summary {
                            Text(summary).font(.headline).foregroundColor(Brand.navy)
                        }
                        if let hint {
                            Text(hint).font(.subheadline).foregroundColor(Brand.muted)
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(14)
                    .background(.regularMaterial, in: RoundedRectangle(cornerRadius: Brand.radius, style: .continuous))
                    .padding(.horizontal, 16)
                    .padding(.bottom, 12)
                }
            }
    }
}

private struct MapFloatingButton: View {
    let systemImage: String
    let label: String
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            Image(systemName: systemImage)
                .font(.system(size: 15, weight: .semibold))
                .foregroundColor(Brand.navy)
                .frame(width: 40, height: 40)
                .background(.regularMaterial, in: Circle())
                .shadow(color: .black.opacity(0.15), radius: 4, y: 1)
        }
        .accessibilityLabel(label)
    }
}

private func mapLine(for corridor: TrafficCorridor) -> CorridorMapLine {
    CorridorMapLine(id: corridor.id, points: corridor.geometry, segments: corridor.segments, plainLevel: corridor.latest?.level)
}

private func mapPins(origin: CorridorPlace?, destination: CorridorPlace?, via: [CorridorPlace]) -> [CorridorMapPin] {
    var pins: [CorridorMapPin] = []
    if let origin {
        pins.append(CorridorMapPin(id: "origin", latitude: origin.latitude, longitude: origin.longitude, title: origin.label, kind: .origin))
    }
    for (index, stop) in via.enumerated() {
        pins.append(CorridorMapPin(id: "via-\(index)", latitude: stop.latitude, longitude: stop.longitude, title: stop.label, kind: .via(index + 1)))
    }
    if let destination {
        pins.append(CorridorMapPin(id: "destination", latitude: destination.latitude, longitude: destination.longitude, title: destination.label, kind: .destination))
    }
    return pins
}

private struct TrafficLegend: View {
    var body: some View {
        HStack(spacing: 10) {
            ForEach([1, 2, 3, 4], id: \.self) { level in
                HStack(spacing: 4) {
                    RoundedRectangle(cornerRadius: 2).fill(TrafficStyle.color(level)).frame(width: 14, height: 4)
                    Text(TrafficStyle.label(level)).font(.caption2).foregroundColor(Brand.muted)
                }
            }
        }
    }
}

// MARK: - List

/// Every corridor the company watches: one map with all of them on it, then
/// a card each — worst traffic first — with live time, delay, trend and the
/// last six hours as a sparkline. Readings come from the server's schedule;
/// opening this page never costs a Google request.
struct TrafficCorridorsListView: View {
    @EnvironmentObject private var model: AppModel

    @State private var list: TrafficCorridorList?
    @State private var loading = true
    @State private var errorMessage: String?
    @State private var creating = false

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 12) {
                if let errorMessage { ErrorBanner(message: errorMessage) }

                if let list {
                    statusLine(list)
                    if !list.corridors.isEmpty {
                        overviewMap(list.corridors)
                    }
                }

                if loading && list == nil {
                    ProgressView().frame(maxWidth: .infinity, minHeight: 160)
                } else if let list, list.corridors.isEmpty {
                    Card {
                        EmptyNote(
                            title: "No corridors yet",
                            detail: "Add a route you drive often — terminal to warehouse, yard to bridge — and its live traffic shows here."
                        )
                        Button {
                            creating = true
                        } label: {
                            Label("Add a corridor", systemImage: "plus")
                        }
                        .buttonStyle(PrimaryButtonStyle())
                    }
                } else if let list {
                    ForEach(list.corridors) { corridor in
                        NavigationLink {
                            TrafficCorridorDetailView(
                                corridorId: corridor.id,
                                name: corridor.name,
                                canCheckNow: list.canCheckNow,
                                onChange: { Task { await load(silent: true) } }
                            )
                        } label: {
                            corridorCard(corridor)
                        }
                        .buttonStyle(.plain)
                    }
                }
            }
            .padding(16)
        }
        .screenBackground()
        .navigationTitle("Corridor Watches")
        .navigationBarTitleDisplayMode(.inline)
        .lightBar()
        .toolbar {
            ToolbarItem(placement: .primaryAction) {
                Button {
                    creating = true
                } label: {
                    Image(systemName: "plus")
                }
                .accessibilityLabel("Add a corridor")
            }
        }
        .sheet(isPresented: $creating) {
            NewCorridorView(
                googleReady: list?.googleReady ?? false,
                sensorsAllowed: list?.sensorsAllowed ?? true,
                sensorsOnly: list?.trafficSource == "SENSORS"
            ) { _ in
                creating = false
                Task { await load(silent: true) }
            }
            .sheetChrome()
        }
        .task { await load() }
        .task { await silentRefreshLoop() }
        .refreshable { await load() }
    }

    private func statusLine(_ list: TrafficCorridorList) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            if let lastUpdated = list.lastUpdated {
                UpdatedLabel(date: lastUpdated, intervalMinutes: list.intervalMinutes)
            }
            if list.trafficSource == "SENSORS", list.corridors.contains(where: { $0.source == .google }) {
                Text("Your company uses the free NYC DOT sensors only, so corridors set up with Google no longer update.")
                    .font(.caption).foregroundColor(Brand.warn)
            } else if !list.googleReady, list.corridors.contains(where: { $0.source == .google }) {
                Text("Google traffic checks are paused until a dispatcher adds a Google Maps key in Settings.")
                    .font(.caption).foregroundColor(Brand.warn)
            } else if !list.checkingNow {
                Text("Outside checking hours (\(TrafficStyle.hourLabel(list.activeStartHour % 24))–\(TrafficStyle.hourLabel(list.activeEndHour % 24))). Showing the last reading.")
                    .font(.caption).foregroundColor(Brand.muted)
            }
        }
    }

    private func overviewMap(_ corridors: [TrafficCorridor]) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            ExpandableCorridorMap(lines: corridors.filter(\.enabled).map(mapLine(for:)), height: 260)
            TrafficLegend()
        }
    }

    private func corridorCard(_ corridor: TrafficCorridor) -> some View {
        Card {
            HStack(alignment: .top, spacing: 10) {
                RoundedRectangle(cornerRadius: 2)
                    .fill(corridor.enabled ? TrafficStyle.color(corridor.latest?.level ?? 1) : Brand.line)
                    .frame(width: 4)
                VStack(alignment: .leading, spacing: 3) {
                    Text(corridor.name).font(.body.weight(.bold)).foregroundColor(Brand.navy)
                    Text("\(corridor.origin.label) → \(corridor.destination.label)")
                        .font(.caption).foregroundColor(Brand.muted).lineLimit(1)
                    Text(TrafficStyle.miles(corridor.lengthMeters) + " · " + sourceLine(corridor))
                        .font(.caption2).foregroundColor(Brand.muted)
                }
                Spacer(minLength: 0)
                Image(systemName: "chevron.right").font(.caption.weight(.bold)).foregroundColor(Brand.muted.opacity(0.5))
            }

            if !corridor.enabled {
                Text("Paused").font(.subheadline.weight(.semibold)).foregroundColor(Brand.muted)
            } else if let latest = corridor.latest {
                HStack(alignment: .center, spacing: 12) {
                    VStack(alignment: .leading, spacing: 0) {
                        HStack(alignment: .firstTextBaseline, spacing: 3) {
                            Text("\(TrafficStyle.minutes(latest.truckEtaSeconds))").font(.title.weight(.bold)).foregroundColor(Brand.navy)
                            Text("min").font(.caption).foregroundColor(Brand.muted)
                        }
                        Text(latest.delaySeconds >= 60 ? "+\(TrafficStyle.minutes(latest.delaySeconds)) min traffic" : "No delay")
                            .font(.caption.weight(.semibold))
                            .foregroundColor(latest.delaySeconds >= 60 ? TrafficStyle.color(max(2, latest.level)) : Brand.ok)
                    }
                    if corridor.spark.count > 1 {
                        sparkline(corridor.spark, level: latest.level)
                            .frame(maxWidth: .infinity, minHeight: 40, maxHeight: 40)
                    } else {
                        Spacer(minLength: 0)
                    }
                    VStack(alignment: .trailing, spacing: 6) {
                        LevelPill(level: latest.level)
                        CorridorTrendBadge(trend: latest.trend)
                    }
                }
            } else {
                Text("Waiting for the first check").font(.subheadline).foregroundColor(Brand.muted)
            }

            if corridor.incidentStatus == "ok", !corridor.incidents.isEmpty {
                Label(
                    corridor.incidents.count == 1 ? "1 incident near the route" : "\(corridor.incidents.count) incidents near the route",
                    systemImage: "exclamationmark.octagon.fill"
                )
                .font(.caption.weight(.semibold)).foregroundColor(Brand.danger)
            }

            if let error = corridor.lastError {
                Label(error, systemImage: "exclamationmark.triangle.fill")
                    .font(.caption).foregroundColor(Brand.warn)
            }
        }
    }

    private func sourceLine(_ corridor: TrafficCorridor) -> String {
        switch corridor.source {
        case .google: return "Google traffic"
        case .sensors:
            let share = Int(((corridor.sensorCoverage ?? 0) * 100).rounded())
            return "NYC DOT sensors (\(share)% of route)"
        }
    }

    private func sparkline(_ values: [Double], level: Int) -> some View {
        let points = Array(values.enumerated())
        let low = (values.min() ?? 0) * 0.95
        let high = max((values.max() ?? 1) * 1.05, low + 1)
        return Chart(points, id: \.offset) { item in
            LineMark(x: .value("Check", item.offset), y: .value("Minutes", item.element))
                .foregroundStyle(TrafficStyle.color(level))
                .interpolationMethod(.monotone)
                .lineStyle(StrokeStyle(lineWidth: 2))
        }
        .chartXAxis(.hidden)
        .chartYAxis(.hidden)
        .chartYScale(domain: low...high)
        .chartLegend(.hidden)
    }

    private func silentRefreshLoop() async {
        while !Task.isCancelled {
            try? await Task.sleep(nanoseconds: 60_000_000_000)
            if Task.isCancelled { return }
            await load(silent: true)
        }
    }

    private func load(silent: Bool = false) async {
        guard let api = model.api else { return }
        if !silent { loading = true }
        do {
            list = try await api.get("/api/traffic-corridors")
            errorMessage = nil
        } catch {
            if !silent { errorMessage = model.handle(error) }
        }
        loading = false
    }
}

// MARK: - Detail

/// One corridor: its truck route colored by live traffic, the numbers that
/// matter (truck time now, delay, usual for this hour), a day or week chart,
/// and averages by hour of day to show the best time to run it.
struct TrafficCorridorDetailView: View {
    @EnvironmentObject private var model: AppModel
    @Environment(\.dismiss) private var dismiss

    let corridorId: String
    let name: String
    let canCheckNow: Bool
    var onChange: () -> Void = {}

    @State private var detail: TrafficCorridorDetail?
    @State private var range = "day"
    @State private var loading = true
    @State private var busy = false
    @State private var errorMessage: String?
    @State private var renaming = false
    @State private var newName = ""
    @State private var confirmingDelete = false

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 14) {
                if let errorMessage { ErrorBanner(message: errorMessage) }

                if let detail {
                    let corridor = detail.corridor
                    VStack(alignment: .leading, spacing: 8) {
                        ExpandableCorridorMap(
                            lines: [mapLine(for: corridor)],
                            pins: mapPins(origin: corridor.origin, destination: corridor.destination, via: corridor.via),
                            height: 340,
                            summary: corridor.name
                        )
                        TrafficLegend()
                    }

                    if let latest = corridor.latest {
                        UpdatedLabel(date: latest.recordedAt, intervalMinutes: nil)
                    }
                    if let error = corridor.lastError {
                        Label(error, systemImage: "exclamationmark.triangle.fill")
                            .font(.caption).foregroundColor(Brand.warn)
                    }

                    numbers(corridor)
                    incidentsCard(corridor)
                    chartCard(detail)
                    hourCard(detail.byHour)
                    stretchesCard(corridor)
                    actions(corridor)
                } else if loading {
                    ProgressView().frame(maxWidth: .infinity, minHeight: 240)
                }
            }
            .padding(16)
        }
        .screenBackground()
        .navigationTitle(detail?.corridor.name ?? name)
        .navigationBarTitleDisplayMode(.inline)
        .lightBar()
        .task { await load() }
        .task { await silentRefreshLoop() }
        .refreshable { await load() }
        .onChange(of: range) { _ in Task { await load() } }
        .alert("Rename corridor", isPresented: $renaming) {
            TextField("Name", text: $newName)
            Button("Cancel", role: .cancel) {}
            Button("Save") { Task { await patch(CorridorPatchRequest(name: newName.trimmingCharacters(in: .whitespaces), enabled: nil)) } }
        }
        .confirmationDialog("Remove this corridor and its history?", isPresented: $confirmingDelete, titleVisibility: .visible) {
            Button("Remove corridor", role: .destructive) { Task { await remove() } }
            Button("Cancel", role: .cancel) {}
        }
    }

    private func numbers(_ corridor: TrafficCorridor) -> some View {
        Card {
            if let latest = corridor.latest {
                HStack {
                    LevelPill(level: latest.level)
                    Spacer(minLength: 0)
                    CorridorTrendBadge(trend: latest.trend)
                }
                HStack(alignment: .lastTextBaseline, spacing: 18) {
                    VStack(alignment: .leading, spacing: 0) {
                        HStack(alignment: .firstTextBaseline, spacing: 5) {
                            Text("\(TrafficStyle.minutes(latest.truckEtaSeconds))")
                                .font(.system(size: 46, weight: .bold)).foregroundColor(Brand.navy)
                            Text("min").font(.title3).foregroundColor(Brand.muted)
                        }
                        Text("Truck, right now").font(.caption).foregroundColor(Brand.muted)
                    }
                    Rectangle().fill(Brand.line).frame(width: 1, height: 44)
                    VStack(alignment: .leading, spacing: 2) {
                        Text(latest.delaySeconds >= 60 ? "+\(TrafficStyle.minutes(latest.delaySeconds)) min" : "No delay")
                            .font(.title3.weight(.semibold))
                            .foregroundColor(latest.delaySeconds >= 60 ? TrafficStyle.color(max(2, latest.level)) : Brand.ok)
                        Text("Traffic delay").font(.caption).foregroundColor(Brand.muted)
                    }
                }
                Rectangle().fill(Brand.line).frame(height: 1)
                HStack(spacing: 0) {
                    if corridor.source == .sensors {
                        fact("Timed by sensors", corridor.liveCoverage.map { "\(Int(($0 * 100).rounded()))% of route" } ?? "—")
                    } else {
                        fact("Car, now", TrafficStyle.duration(latest.travelTimeSeconds))
                    }
                    fact("Truck, no traffic", TrafficStyle.duration(corridor.truckFreeFlowSeconds))
                    fact("Usual now", latest.usualSeconds.map(TrafficStyle.duration) ?? "—")
                }
                Text(corridor.source == .sensors
                    ? "\(TrafficStyle.miles(corridor.lengthMeters)) truck route from Valhalla. Live speeds from NYC DOT sensors; stretches without a sensor are timed at the truck's no-traffic pace and drawn gray."
                    : "\(TrafficStyle.miles(corridor.lengthMeters)) truck route from Valhalla. Live traffic from Google Maps.")
                    .font(.caption2).foregroundColor(Brand.muted)
            } else {
                EmptyNote(title: "No reading yet", detail: "The first traffic check shows here as soon as the server runs it.")
            }
        }
    }

    @ViewBuilder
    private func incidentsCard(_ corridor: TrafficCorridor) -> some View {
        if corridor.source == .sensors {
            Card {
                Text("Incidents near the route (511NY)").font(.footnote.weight(.semibold)).foregroundColor(Brand.muted)
                switch corridor.incidentStatus ?? "" {
                case "ok":
                    if corridor.incidents.isEmpty {
                        Label("None reported right now", systemImage: "checkmark.circle").font(.subheadline).foregroundColor(Brand.ok)
                    } else {
                        ForEach(Array(corridor.incidents.enumerated()), id: \.offset) { _, incident in
                            VStack(alignment: .leading, spacing: 2) {
                                HStack(spacing: 6) {
                                    Image(systemName: "exclamationmark.octagon.fill").foregroundColor(Brand.danger)
                                    Text(incident.type).font(.subheadline.weight(.semibold)).foregroundColor(Brand.navy)
                                    if incident.match != "road_and_direction_match" {
                                        Text("may not be your direction").font(.caption2).foregroundColor(Brand.muted)
                                    }
                                }
                                if !incident.description.isEmpty {
                                    Text(incident.description).font(.caption).foregroundColor(Brand.ink).lineLimit(3)
                                }
                                Text([incident.road, incident.direction].filter { !$0.isEmpty }.joined(separator: " · "))
                                    .font(.caption2).foregroundColor(Brand.muted)
                            }
                        }
                    }
                case "not_configured":
                    Text("Not set up on your server (needs a free 511NY key).").font(.caption).foregroundColor(Brand.muted)
                default:
                    Text("Incident reports aren't available right now, so no news here isn't a sign the road is clear.")
                        .font(.caption).foregroundColor(Brand.warn)
                }
            }
        }
    }

    private func fact(_ label: String, _ value: String) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(value).font(.subheadline.weight(.semibold)).foregroundColor(Brand.navy)
            Text(label).font(.caption2).foregroundColor(Brand.muted)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private func chartCard(_ detail: TrafficCorridorDetail) -> some View {
        Card {
            HStack {
                Text(range == "week" ? "Past 7 days" : "Past 24 hours")
                    .font(.footnote.weight(.semibold)).foregroundColor(Brand.muted)
                Spacer(minLength: 8)
                Picker("Range", selection: $range) {
                    Text("Day").tag("day")
                    Text("Week").tag("week")
                }
                .pickerStyle(.segmented)
                .frame(width: 140)
            }

            if detail.history.count > 1 {
                Chart {
                    ForEach(detail.history) { point in
                        AreaMark(x: .value("Time", point.recordedAt), y: .value("Minutes", Double(point.truckEtaSeconds) / 60))
                            .foregroundStyle(LinearGradient(colors: [Brand.linkBlue.opacity(0.2), Brand.linkBlue.opacity(0)], startPoint: .top, endPoint: .bottom))
                            .interpolationMethod(.monotone)
                        LineMark(x: .value("Time", point.recordedAt), y: .value("Minutes", Double(point.truckEtaSeconds) / 60), series: .value("Series", "Truck"))
                            .foregroundStyle(Brand.linkBlue)
                            .lineStyle(StrokeStyle(lineWidth: 2))
                            .interpolationMethod(.monotone)
                        if detail.corridor.source == .google {
                            LineMark(x: .value("Time", point.recordedAt), y: .value("Minutes", Double(point.travelTimeSeconds) / 60), series: .value("Series", "Car"))
                                .foregroundStyle(Brand.sky)
                                .lineStyle(StrokeStyle(lineWidth: 1.5))
                                .interpolationMethod(.monotone)
                        }
                        LineMark(x: .value("Time", point.recordedAt), y: .value("Minutes", Double(point.staticSeconds) / 60), series: .value("Series", "No traffic"))
                            .foregroundStyle(Brand.muted.opacity(0.6))
                            .lineStyle(StrokeStyle(lineWidth: 1, dash: [4, 4]))
                    }
                }
                .chartLegend(.hidden)
                .chartYAxisLabel("min")
                .frame(height: 200)

                HStack(spacing: 12) {
                    legendDot(Brand.linkBlue, "Truck")
                    if detail.corridor.source == .google { legendDot(Brand.sky, "Car (Google)") }
                    legendDot(Brand.muted, "No traffic")
                }

                if let stats = detail.stats {
                    Rectangle().fill(Brand.line).frame(height: 1)
                    HStack(spacing: 0) {
                        fact("Fastest", TrafficStyle.duration(stats.minSeconds))
                        fact("Average", TrafficStyle.duration(stats.averageSeconds))
                        fact("Slowest", TrafficStyle.duration(stats.maxSeconds))
                    }
                    Text(detail.corridor.source == .google ? "Car times from \(stats.checks) checks." : "From \(stats.checks) sensor readings.")
                        .font(.caption2).foregroundColor(Brand.muted)
                }
            } else {
                EmptyNote(title: "Not enough history yet", detail: "The chart fills in as checks come in.")
            }
        }
    }

    private func hourCard(_ hours: [CorridorHourly]) -> some View {
        Card {
            Text("Average by hour, past week").font(.footnote.weight(.semibold)).foregroundColor(Brand.muted)
            if hours.count >= 3, let best = hours.min(by: { $0.averageSeconds < $1.averageSeconds }) {
                let low = Double(best.averageSeconds)
                Chart(hours) { hour in
                    BarMark(x: .value("Hour", TrafficStyle.hourLabel(hour.hour)), y: .value("Minutes", Double(hour.averageSeconds) / 60))
                        .foregroundStyle(TrafficStyle.color(levelFor(Double(hour.averageSeconds), low: low)))
                        .cornerRadius(3)
                }
                .chartLegend(.hidden)
                .chartXAxis {
                    AxisMarks(values: .automatic(desiredCount: 8))
                }
                .frame(height: 160)
                Label("Quickest around \(TrafficStyle.hourLabel(best.hour)): about \(TrafficStyle.duration(best.averageSeconds))", systemImage: "sparkles")
                    .font(.caption.weight(.semibold)).foregroundColor(Brand.ok)
            } else {
                Text("Shows once there are checks across a few different hours.")
                    .font(.caption).foregroundColor(Brand.muted)
            }
        }
    }

    private func levelFor(_ seconds: Double, low: Double) -> Int {
        guard low > 0 else { return 1 }
        let ratio = seconds / low
        if ratio < 1.15 { return 1 }
        if ratio < 1.4 { return 2 }
        if ratio < 1.8 { return 3 }
        return 4
    }

    @ViewBuilder
    private func stretchesCard(_ corridor: TrafficCorridor) -> some View {
        let slow = corridor.segments.filter { $0.level >= 2 }
        if !slow.isEmpty {
            Card {
                Text("Slow stretches").font(.footnote.weight(.semibold)).foregroundColor(Brand.muted)
                ForEach(Array(slow.enumerated()), id: \.offset) { _, segment in
                    HStack(spacing: 10) {
                        RoundedRectangle(cornerRadius: 2).fill(TrafficStyle.color(segment.level)).frame(width: 4, height: 28)
                        Text(stretchLabel(segment, in: corridor)).font(.subheadline).foregroundColor(Brand.navy)
                        Spacer(minLength: 0)
                        Text("+\(TrafficStyle.minutes(max(0, segment.durationSeconds - segment.staticSeconds))) min")
                            .font(.subheadline.weight(.semibold))
                            .foregroundColor(TrafficStyle.color(segment.level))
                    }
                }
            }
        }
    }

    /// "Mile 4–7" along the route, from the line's own geometry.
    private func stretchLabel(_ segment: CorridorSegment, in corridor: TrafficCorridor) -> String {
        let points = corridor.geometry
        func milesTo(_ index: Int) -> Int {
            var meters = 0.0
            var i = 1
            while i <= min(index, points.count - 1) {
                let a = CLLocation(latitude: points[i - 1][0], longitude: points[i - 1][1])
                let b = CLLocation(latitude: points[i][0], longitude: points[i][1])
                meters += a.distance(from: b)
                i += 1
            }
            return Int((meters / 1609.344).rounded())
        }
        let start = milesTo(segment.startIndex)
        let end = max(start + 1, milesTo(segment.endIndex))
        return "Mile \(start)–\(end) · \(TrafficStyle.label(segment.level))"
    }

    @ViewBuilder
    private func actions(_ corridor: TrafficCorridor) -> some View {
        VStack(spacing: 10) {
            if canCheckNow {
                Button {
                    Task { await checkNow() }
                } label: {
                    Label(
                        busy ? "Checking…" : corridor.source == .google ? "Check now (uses 1 Google request)" : "Refresh from sensors",
                        systemImage: "arrow.clockwise"
                    )
                }
                .buttonStyle(SecondaryButtonStyle())
                .disabled(busy)
            }
            if corridor.canEdit {
                Button {
                    Task { await patch(CorridorPatchRequest(name: nil, enabled: !corridor.enabled)) }
                } label: {
                    Label(corridor.enabled ? "Pause watching" : "Resume watching", systemImage: corridor.enabled ? "pause.circle" : "play.circle")
                }
                .buttonStyle(SecondaryButtonStyle())
                .disabled(busy)

                Button {
                    newName = corridor.name
                    renaming = true
                } label: {
                    Label("Rename", systemImage: "pencil")
                }
                .buttonStyle(SecondaryButtonStyle())
                .disabled(busy)

                Button(role: .destructive) {
                    confirmingDelete = true
                } label: {
                    Text("Remove corridor").font(.subheadline.weight(.semibold)).foregroundColor(Brand.danger)
                }
                .padding(.top, 4)
                .disabled(busy)
            }
        }
    }

    private func legendDot(_ color: Color, _ label: String) -> some View {
        HStack(spacing: 4) {
            Circle().fill(color).frame(width: 6, height: 6)
            Text(label).font(.caption2).foregroundColor(Brand.muted)
        }
    }

    private func silentRefreshLoop() async {
        while !Task.isCancelled {
            try? await Task.sleep(nanoseconds: 60_000_000_000)
            if Task.isCancelled { return }
            await load(silent: true)
        }
    }

    private func load(silent: Bool = false) async {
        guard let api = model.api else { return }
        if !silent { loading = true }
        do {
            detail = try await api.get("/api/traffic-corridors/\(corridorId)", query: ["range": range])
            errorMessage = nil
        } catch {
            if !silent { errorMessage = model.handle(error) }
        }
        loading = false
    }

    private func patch(_ body: CorridorPatchRequest) async {
        guard let api = model.api else { return }
        busy = true
        defer { busy = false }
        do {
            let updated: TrafficCorridorDetail = try await api.patch("/api/traffic-corridors/\(corridorId)", body: body)
            if range == "day" { detail = updated } else { await load(silent: true) }
            onChange()
        } catch {
            errorMessage = model.handle(error)
        }
    }

    private func checkNow() async {
        guard let api = model.api else { return }
        busy = true
        defer { busy = false }
        do {
            let updated: TrafficCorridorDetail = try await api.post("/api/traffic-corridors/\(corridorId)/check")
            range = "day"
            detail = updated
            errorMessage = nil
            onChange()
        } catch {
            errorMessage = model.handle(error)
        }
    }

    private func remove() async {
        guard let api = model.api else { return }
        busy = true
        defer { busy = false }
        do {
            let _: CorridorDeleteReply = try await api.delete("/api/traffic-corridors/\(corridorId)")
            onChange()
            dismiss()
        } catch {
            errorMessage = model.handle(error)
        }
    }
}

// MARK: - New corridor

/// Address search through the Yard Link server's geocoder, used to pick a
/// corridor's ends and stops. The phone asks nobody but its server.
@MainActor
final class PlaceSearcher: ObservableObject {
    @Published var query = "" {
        didSet { schedule() }
    }
    @Published private(set) var results: [GeocodeHit] = []
    var api: APIClient?

    private var pending: Task<Void, Never>?

    func clear() {
        pending?.cancel()
        query = ""
        results = []
    }

    /// Waits for a pause in typing, then asks the server once.
    private func schedule() {
        pending?.cancel()
        let text = query.trimmingCharacters(in: .whitespaces)
        guard text.count >= 3, let api else {
            results = []
            return
        }
        pending = Task { [weak self] in
            try? await Task.sleep(nanoseconds: 300_000_000)
            if Task.isCancelled { return }
            let reply: GeocodeSearchReply? = try? await api.get("/api/geocode/search", query: ["q": text, "limit": "6"])
            if Task.isCancelled { return }
            self?.results = reply?.results ?? []
        }
    }
}

/// Draw a new corridor: pick its ends (search, or press and hold on the map),
/// add stops to steer it, and see the truck route Valhalla would follow
/// before saving. Nothing here costs a Google request until Save.
struct NewCorridorView: View {
    @EnvironmentObject private var model: AppModel
    @Environment(\.dismiss) private var dismiss

    /// Whether a Google key is saved, so Google can be offered as a source.
    var googleReady: Bool = true
    /// False when the company uses Google only; the sensor option is hidden.
    var sensorsAllowed: Bool = true
    /// Google is shown unless the company uses sensors only (then it's hidden, not greyed).
    var sensorsOnly: Bool = false
    var onSaved: (TrafficCorridorDetail) -> Void

    private enum Slot: Hashable { case origin, destination, via }

    @State private var name = ""
    @State private var origin: CorridorPlace?
    @State private var destination: CorridorPlace?
    @State private var via: [CorridorPlace] = []
    @State private var editing: Slot? = .origin
    @StateObject private var searcher = PlaceSearcher()
    @State private var preview: CorridorRoutePreview.Route?
    @State private var sensorCoverage: Double?
    @State private var source: CorridorSource = .google
    @State private var previewing = false
    @State private var watchReturn = false
    @State private var saving = false
    @State private var errorMessage: String?
    /// Set when the corridor saved but its return trip didn't; Save becomes Done.
    @State private var savedOnly: TrafficCorridorDetail?

    private var sensorsOffered: Bool { sensorsAllowed && (sensorCoverage ?? 0) > 0 }
    private var googleAllowedHere: Bool { !sensorsOnly }

    private var canSave: Bool {
        guard origin != nil, destination != nil, preview != nil, !saving else { return false }
        return source == .sensors ? sensorsOffered : googleReady
    }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    if let errorMessage { ErrorBanner(message: errorMessage) }

                    VStack(alignment: .leading, spacing: 6) {
                        ExpandableCorridorMap(
                            lines: preview.map { [CorridorMapLine(id: "preview", points: $0.geometry, segments: [], plainLevel: nil)] } ?? [],
                            pins: mapPins(origin: origin, destination: destination, via: via),
                            height: 380,
                            hint: "Press and hold on the map to set \(slotName(editing ?? nextEmptySlot)).",
                            summary: previewSummary,
                            onLongPress: { coordinate in dropPin(coordinate) }
                        )
                        Text("Press and hold on the map to set \(slotName(editing ?? nextEmptySlot)).")
                            .font(.caption).foregroundColor(Brand.muted)
                    }

                    routeSummary
                    if preview != nil { sourcePicker }

                    VStack(alignment: .leading, spacing: 8) {
                        FieldLabel(text: "Name")
                        FieldBox {
                            TextField("e.g. Port Newark → Edison", text: $name)
                        }
                    }

                    placeRow(title: "From", place: origin, slot: .origin, tint: Brand.ok)
                    ForEach(Array(via.enumerated()), id: \.offset) { index, stop in
                        HStack(spacing: 10) {
                            Image(systemName: "\(index + 1).circle.fill").foregroundColor(Brand.muted)
                            Text(stop.label).font(.subheadline).foregroundColor(Brand.navy).lineLimit(1)
                            Spacer(minLength: 0)
                            Button {
                                via.remove(at: index)
                                Task { await refreshPreview() }
                            } label: {
                                Image(systemName: "minus.circle.fill").foregroundColor(Brand.danger)
                            }
                            .accessibilityLabel("Remove stop \(index + 1)")
                        }
                        .padding(12)
                        .cardSurface(radius: Brand.controlRadius)
                    }
                    placeRow(title: "To", place: destination, slot: .destination, tint: Brand.danger)

                    if via.count < 5 {
                        Button {
                            editing = .via
                            searcher.clear()
                        } label: {
                            Label("Add a stop to steer the route", systemImage: "plus.circle")
                                .font(.subheadline.weight(.semibold))
                        }
                    }

                    if let editing {
                        searchPanel(for: editing)
                    }

                    Toggle(isOn: $watchReturn) {
                        VStack(alignment: .leading, spacing: 2) {
                            Text("Also watch the return trip").font(.subheadline.weight(.semibold)).foregroundColor(Brand.navy)
                            Text(source == .google ? "Adds a second corridor the other way. Each Google corridor uses its share of the free checks." : "Adds a second corridor the other way, if sensors cover it too.")
                                .font(.caption).foregroundColor(Brand.muted)
                        }
                    }
                    .tint(Brand.linkBlue)

                    if let savedOnly {
                        Button {
                            onSaved(savedOnly)
                        } label: {
                            Text("Done")
                        }
                        .buttonStyle(PrimaryButtonStyle())
                    } else {
                        Button {
                            Task { await save() }
                        } label: {
                            Text(saving ? "Saving…" : "Start watching")
                        }
                        .buttonStyle(PrimaryButtonStyle())
                        .disabled(!canSave)
                    }
                }
                .padding(16)
            }
            .scrollDismissesKeyboard(.interactively)
            .onAppear { searcher.api = model.api }
            .screenBackground()
            .navigationTitle("New corridor")
            .navigationBarTitleDisplayMode(.inline)
            .lightBar()
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { dismiss() }
                }
            }
        }
    }

    /// One line for the full-screen map: the route so far.
    private var previewSummary: String? {
        if previewing { return "Finding the truck route…" }
        guard let preview else { return nil }
        return "\(TrafficStyle.miles(preview.lengthMeters)) · \(TrafficStyle.duration(preview.durationSeconds)) with no traffic"
    }

    @ViewBuilder
    private var routeSummary: some View {
        if previewing {
            HStack(spacing: 8) {
                ProgressView()
                Text("Finding the truck route…").font(.subheadline).foregroundColor(Brand.muted)
            }
        } else if let preview {
            Card {
                HStack(spacing: 18) {
                    VStack(alignment: .leading, spacing: 2) {
                        Text(TrafficStyle.miles(preview.lengthMeters)).font(.title3.weight(.bold)).foregroundColor(Brand.navy)
                        Text("Truck route").font(.caption).foregroundColor(Brand.muted)
                    }
                    VStack(alignment: .leading, spacing: 2) {
                        Text(TrafficStyle.duration(preview.durationSeconds)).font(.title3.weight(.bold)).foregroundColor(Brand.navy)
                        Text("With no traffic").font(.caption).foregroundColor(Brand.muted)
                    }
                }
                ForEach(preview.warnings, id: \.self) { warning in
                    Label(warning, systemImage: "exclamationmark.triangle").font(.caption).foregroundColor(Brand.warn)
                }
                Text("Built for your company's truck profile: height, weight and length limits, and roads closed to trucks, are kept out.")
                    .font(.caption2).foregroundColor(Brand.muted)
            }
        }
    }

    private var sourcePicker: some View {
        Card {
            Text("Live traffic from").font(.footnote.weight(.semibold)).foregroundColor(Brand.muted)
            if sensorsAllowed {
                sourceOption(
                    .sensors,
                    title: "NYC DOT sensors (free)",
                    detail: sensorsOffered
                        ? "Sensors cover \(Int(((sensorCoverage ?? 0) * 100).rounded()))% of this route; the rest is timed at the truck's no-traffic pace. Updated about every 5 minutes. Includes 511NY incidents if your server has a key."
                        : (sensorCoverage == nil ? "The sensor service isn't available on your server right now." : "No NYC DOT sensors lie along this route."),
                    enabled: sensorsOffered
                )
            }
            if googleAllowedHere {
                sourceOption(
                    .google,
                    title: "Google Maps",
                    detail: googleReady
                        ? "Live traffic for the whole route, checked on your company's schedule within Google's free allowance."
                        : "Needs a Google Maps key in Settings on the web.",
                    enabled: googleReady
                )
            }
            if sensorCoverage != nil, !sensorsOffered, !googleReady, sensorsAllowed {
                Label(
                    "This route can't be watched yet: no NYC DOT sensors lie along it, and Google needs a Maps key. Sensors cover NYC expressways and bridges; a dispatcher can add a Google key in Settings on the web for any road.",
                    systemImage: "exclamationmark.triangle"
                )
                .font(.caption).foregroundColor(Brand.warn)
            }
            if !sensorsAllowed && !googleReady {
                Text("Your company uses Google for corridor traffic, but no Google Maps key is saved yet. A dispatcher can add it in Settings on the web.")
                    .font(.caption).foregroundColor(Brand.warn)
            }
        }
    }

    private func sourceOption(_ option: CorridorSource, title: String, detail: String, enabled: Bool) -> some View {
        Button {
            source = option
        } label: {
            HStack(alignment: .top, spacing: 10) {
                Image(systemName: source == option ? "largecircle.fill.circle" : "circle")
                    .foregroundColor(enabled ? Brand.linkBlue : Brand.line)
                VStack(alignment: .leading, spacing: 2) {
                    Text(title).font(.subheadline.weight(.semibold)).foregroundColor(enabled ? Brand.navy : Brand.muted)
                    Text(detail).font(.caption).foregroundColor(Brand.muted)
                }
                Spacer(minLength: 0)
            }
        }
        .buttonStyle(.plain)
        .disabled(!enabled)
    }

    private func placeRow(title: String, place: CorridorPlace?, slot: Slot, tint: Color) -> some View {
        Button {
            editing = slot
            searcher.clear()
        } label: {
            HStack(spacing: 10) {
                Circle().fill(tint).frame(width: 10, height: 10)
                VStack(alignment: .leading, spacing: 1) {
                    Text(title).font(.caption.weight(.bold)).foregroundColor(Brand.muted)
                    Text(place?.label ?? "Search or hold on the map")
                        .font(.subheadline)
                        .foregroundColor(place == nil ? Brand.muted : Brand.navy)
                        .lineLimit(1)
                }
                Spacer(minLength: 0)
                Image(systemName: "magnifyingglass").foregroundColor(Brand.muted)
            }
            .padding(12)
            .cardSurface(radius: Brand.controlRadius)
            .overlay(
                RoundedRectangle(cornerRadius: Brand.controlRadius, style: .continuous)
                    .stroke(editing == slot ? Brand.linkBlue : .clear, lineWidth: 2)
            )
        }
        .buttonStyle(.plain)
    }

    private func searchPanel(for slot: Slot) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            SearchField(prompt: "Search for \(slotName(slot))", text: $searcher.query)
            ForEach(searcher.results, id: \.self) { result in
                Button {
                    let label = result.addressLine1 ?? result.displayName
                    Task {
                        await set(CorridorPlace(label: label, latitude: result.latitude, longitude: result.longitude), in: slot)
                    }
                } label: {
                    VStack(alignment: .leading, spacing: 2) {
                        Text(result.addressLine1 ?? result.displayName).font(.subheadline.weight(.semibold)).foregroundColor(Brand.navy)
                        Text(result.displayName).font(.caption).foregroundColor(Brand.muted).lineLimit(1)
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.vertical, 6)
                }
                .buttonStyle(.plain)
            }
        }
    }

    private var nextEmptySlot: Slot {
        if origin == nil { return .origin }
        if destination == nil { return .destination }
        return .via
    }

    private func slotName(_ slot: Slot) -> String {
        switch slot {
        case .origin: return "the start"
        case .destination: return "the end"
        case .via: return "a stop"
        }
    }

    private func dropPin(_ coordinate: CLLocationCoordinate2D) {
        let slot = editing ?? nextEmptySlot
        let label = String(format: "Pin %.4f, %.4f", coordinate.latitude, coordinate.longitude)
        Task {
            var place = CorridorPlace(label: label, latitude: coordinate.latitude, longitude: coordinate.longitude)
            // Name the pin by its street, from the server's geocoder.
            if let api = model.api,
               let reply: GeocodeReverseReply = try? await api.get(
                   "/api/geocode/reverse",
                   query: ["lat": String(coordinate.latitude), "lon": String(coordinate.longitude)]
               ),
               let hit = reply.result {
                let named = [hit.addressLine1, hit.city].compactMap { $0 }.joined(separator: ", ")
                place = CorridorPlace(label: named.isEmpty ? hit.displayName : named, latitude: coordinate.latitude, longitude: coordinate.longitude)
            }
            await set(place, in: slot)
        }
    }

    private func set(_ place: CorridorPlace, in slot: Slot) async {
        switch slot {
        case .origin: origin = place
        case .destination: destination = place
        case .via: if via.count < 5 { via.append(place) }
        }
        searcher.clear()
        editing = origin == nil ? .origin : destination == nil ? .destination : nil
        if name.trimmingCharacters(in: .whitespaces).isEmpty, let origin, let destination {
            name = "\(shortLabel(origin)) → \(shortLabel(destination))"
        }
        await refreshPreview()
    }

    private func shortLabel(_ place: CorridorPlace) -> String {
        String(place.label.split(separator: ",").first ?? Substring(place.label)).trimmingCharacters(in: .whitespaces)
    }

    private func refreshPreview() async {
        guard let api = model.api, let origin, let destination else {
            preview = nil
            sensorCoverage = nil
            return
        }
        previewing = true
        defer { previewing = false }
        do {
            let result: CorridorRoutePreview = try await api.post(
                "/api/traffic-corridors/preview",
                body: CorridorRouteRequest(origin: origin, destination: destination, via: via)
            )
            preview = result.route
            sensorCoverage = result.sensorCoverage
            // Free sensors first when they cover a good share; otherwise Google if it's set up.
            // (Settings may limit this to one source; googleReady is already false under "sensors only".)
            if sensorsOffered && ((result.sensorCoverage ?? 0) >= 0.5 || !googleReady) {
                source = .sensors
            } else if googleReady {
                source = .google
            }
            errorMessage = nil
        } catch {
            preview = nil
            sensorCoverage = nil
            errorMessage = model.handle(error)
        }
    }

    private func save() async {
        guard let api = model.api, let origin, let destination else { return }
        saving = true
        defer { saving = false }
        let trimmed = name.trimmingCharacters(in: .whitespaces)
        let title = trimmed.isEmpty ? "\(shortLabel(origin)) → \(shortLabel(destination))" : trimmed
        do {
            let created: TrafficCorridorDetail = try await api.post(
                "/api/traffic-corridors",
                body: CorridorCreateRequest(name: title, origin: origin, destination: destination, via: via, source: source),
                patient: true
            )
            if watchReturn {
                do {
                    let _: TrafficCorridorDetail = try await api.post(
                        "/api/traffic-corridors",
                        body: CorridorCreateRequest(
                            name: "\(shortLabel(destination)) → \(shortLabel(origin))",
                            origin: destination,
                            destination: origin,
                            via: via.reversed(),
                            source: source
                        ),
                        patient: true
                    )
                } catch {
                    savedOnly = created
                    errorMessage = "\(created.corridor.name) is saved. The return trip wasn't added: \(model.handle(error))"
                    return
                }
            }
            onSaved(created)
        } catch {
            errorMessage = model.handle(error)
        }
    }
}
