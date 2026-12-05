import SwiftUI
import UIKit

/// A new vehicle inspection, in three steps:
///
/// 1. **Unit**: which tractor, chassis and box, the odometer, and whether this
///    is a pre-trip, post-trip or a defect found en route.
/// 2. **Walk-around**: the 2D truck. Tap a part, go down its checklist, and
///    report anything wrong with a preset defect, where it is, how bad, a
///    note and photos. Areas turn green as they are walked.
/// 3. **Sign**: review every defect, say whether the truck is safe to run,
///    and sign. Filing it opens a repair ticket and tells dispatch.
struct MaintenanceInspectionView: View {
    @EnvironmentObject private var model: AppModel
    @Environment(\.dismiss) private var dismiss

    let defaults: MaintenanceDefaults?
    let onFiled: (MaintenanceDetail) -> Void

    enum Step: Int, CaseIterable {
        case unit, walkaround, sign

        var title: String {
            switch self {
            case .unit: return "Unit"
            case .walkaround: return "Walk-around"
            case .sign: return "Sign"
            }
        }
    }

    @State private var step: Step = .unit
    @State private var catalog: MaintenanceCatalog?
    @State private var loadError: String?

    // Unit
    @State private var kind: InspectionKind = .preTrip
    @State private var tractor = ""
    @State private var chassisNumber = ""
    @State private var container = ""
    @State private var odometer = ""
    @State private var location = ""

    // Walk-around
    @State private var checkedZones: Set<String> = []
    @State private var defects: [DraftDefect] = []
    @State private var openZone: MaintenanceCatalog.Zone?
    @State private var search = ""
    @State private var editing: DefectEditorTarget?
    @StateObject private var uploader = PhotoUploader()

    // Sign
    @State private var safeToOperate = true
    @State private var signature = ""
    @State private var notes = ""
    @State private var reportPhotos: [DraftPhoto] = []
    @State private var submitting = false
    @State private var submitError: String?
    @State private var confirmingLeave = false
    /// One id per report, kept across retries so a lost answer never files twice.
    @State private var reportId = UUID().uuidString.lowercased()

    private var hasOutOfService: Bool { defects.contains { $0.severity == .oos } }
    private var hasContainer: Bool { !container.trimmingCharacters(in: .whitespaces).isEmpty }

    private var zones: [MaintenanceCatalog.Zone] {
        (catalog?.zones ?? []).filter { $0.unit != "CONTAINER" || hasContainer }
    }

    var body: some View {
        NavigationStack {
            VStack(spacing: 0) {
                StepHeader(step: step)
                Group {
                    if let catalog {
                        switch step {
                        case .unit: unitStep
                        case .walkaround: walkaroundStep(catalog)
                        case .sign: signStep
                        }
                    } else if let loadError {
                        VStack(spacing: 14) {
                            ErrorBanner(message: loadError)
                            Button("Try Again") { Task { await loadCatalog() } }.buttonStyle(SecondaryButtonStyle())
                        }
                        .padding(16)
                        Spacer()
                    } else {
                        ProgressView("Loading the checklist…").frame(maxWidth: .infinity, maxHeight: .infinity)
                    }
                }
            }
            .screenBackground()
            .navigationTitle("New Inspection")
            .navigationBarTitleDisplayMode(.inline)
            .lightBar()
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Close") {
                        if defects.isEmpty && checkedZones.isEmpty { dismiss() } else { confirmingLeave = true }
                    }
                }
            }
            .safeAreaInset(edge: .bottom) { if catalog != nil { bottomBar } }
            .navigationDestination(isPresented: Binding(
                get: { openZone != nil },
                set: { if !$0 { openZone = nil } }
            )) {
                if let zone = openZone, let catalog {
                    ZoneChecklistView(
                        zone: zone,
                        catalog: catalog,
                        defects: $defects,
                        uploader: uploader,
                        onDone: {
                            checkedZones.insert(zone.id)
                            openZone = nil
                        }
                    )
                }
            }
            .sheet(item: $editing) { target in
                DefectEditorSheet(target: target, catalog: catalog!, uploader: uploader) { saved in
                    upsert(saved)
                } onDelete: { id in
                    defects.removeAll { $0.id == id }
                }
                .sheetChrome()
            }
            .confirmPrompt(
                "Leave this inspection?",
                message: "What you've checked and the defects you've written up will be lost.",
                isPresented: $confirmingLeave,
                cancelLabel: "Keep Going",
                actions: [.destructive("Leave") { dismiss() }]
            )
            .task { await start() }
            .interactiveDismissDisabled(!defects.isEmpty || !checkedZones.isEmpty)
        }
    }

    // MARK: Step 1 — the unit

    private var unitStep: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 16) {
                SectionTitle(text: "What kind of inspection")
                SegmentChoice(
                    options: InspectionKind.allCases.map { (value: $0, label: $0.label) },
                    selected: kind,
                    onSelect: { kind = $0 }
                )

                SectionTitle(text: "Equipment")
                Card {
                    unitField("Tractor / truck #", text: $tractor, symbol: "truck.box.fill", placeholder: "418")
                    unitField("Chassis #", text: $chassisNumber, symbol: "rectangle.split.3x1.fill", placeholder: "TRAC 123456")
                    unitField("Container # (if loaded)", text: $container, symbol: "shippingbox.fill", placeholder: "MSCU 123456 7")
                    unitField("Odometer", text: $odometer, symbol: "gauge.with.dots.needle.33percent", placeholder: defaults?.lastOdometer.map { "Last: \($0)" } ?? "Miles", numeric: true)
                    unitField("Location (optional)", text: $location, symbol: "mappin.and.ellipse", placeholder: "Yard, terminal or road")
                }

                if let catalog {
                    HStack(spacing: 10) {
                        Image(systemName: "checklist").font(.title3).foregroundColor(Brand.linkBlue)
                        Text("\(zones.count) areas · \(catalog.itemCount) checkpoints · \(catalog.defectCount) preset defects, from the federal DVIR and pre-trip lists.")
                            .font(.footnote)
                            .foregroundColor(Brand.muted)
                    }
                    .padding(12)
                    .background(Brand.skyWash)
                    .clipShape(RoundedRectangle(cornerRadius: Brand.controlRadius, style: .continuous))
                }
            }
            .padding(16)
            .padding(.bottom, 90)
        }
        .scrollDismissesKeyboard(.interactively)
    }

    private func unitField(_ label: String, text: Binding<String>, symbol: String, placeholder: String, numeric: Bool = false) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            FieldLabel(text: label)
            FieldBox {
                HStack(spacing: 10) {
                    Image(systemName: symbol).foregroundColor(Brand.linkBlue).frame(width: 22)
                    TextField(placeholder, text: text)
                        .keyboardType(numeric ? .numberPad : .default)
                        .textInputAutocapitalization(numeric ? .never : .characters)
                        .autocorrectionDisabled()
                }
            }
        }
    }

    // MARK: Step 2 — the walk-around

    private func walkaroundStep(_ catalog: MaintenanceCatalog) -> some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 16) {
                Card {
                    HStack(alignment: .firstTextBaseline) {
                        VStack(alignment: .leading, spacing: 2) {
                            Text("Tap a part of the truck")
                                .font(.headline)
                                .foregroundColor(Brand.navy)
                            Text("\(walkedCount) of \(zones.count) areas checked · \(defects.count) \(defects.count == 1 ? "defect" : "defects")")
                                .font(.footnote)
                                .foregroundColor(Brand.muted)
                        }
                        Spacer()
                        ProgressRing(progress: zones.isEmpty ? 0 : Double(walkedCount) / Double(zones.count))
                            .frame(width: 40, height: 40)
                    }

                    TruckDiagramView(
                        marks: marks,
                        selected: openZone?.id,
                        showsContainer: hasContainer,
                        onTap: { id in
                            if let zone = catalog.zone(id) {
                                UIImpactFeedbackGenerator(style: .light).impactOccurred()
                                openZone = zone
                            }
                        }
                    )
                    .padding(.vertical, 4)

                    Legend()
                }

                SearchField(prompt: "Find a part: brake lamp, glad hand, mirror…", text: $search)

                if !search.trimmingCharacters(in: .whitespaces).isEmpty {
                    searchResults(catalog)
                } else {
                    SectionTitle(text: "Tractor")
                    ForEach(zones.filter { $0.unit == "TRACTOR" }) { zoneRow($0) }
                    SectionTitle(text: "Chassis")
                    ForEach(zones.filter { $0.unit == "CHASSIS" }) { zoneRow($0) }
                    if hasContainer {
                        SectionTitle(text: "Container")
                        ForEach(zones.filter { $0.unit == "CONTAINER" }) { zoneRow($0) }
                    }
                }
            }
            .padding(16)
            .padding(.bottom, 90)
        }
        .scrollDismissesKeyboard(.interactively)
    }

    private var walkedCount: Int {
        zones.filter { zone in checkedZones.contains(zone.id) || defects.contains { $0.zoneId == zone.id } }.count
    }

    private var marks: [String: TruckDiagramView.Mark] {
        var out: [String: TruckDiagramView.Mark] = [:]
        for zone in zones {
            let mine = defects.filter { $0.zoneId == zone.id }
            if let worst = mine.map(\.severity).max(by: { $0.rank < $1.rank }) {
                out[zone.id] = .defects(count: mine.count, worst: worst)
            } else if checkedZones.contains(zone.id) {
                out[zone.id] = .ok
            }
        }
        return out
    }

    private func zoneRow(_ zone: MaintenanceCatalog.Zone) -> some View {
        let mine = defects.filter { $0.zoneId == zone.id }
        let checked = checkedZones.contains(zone.id)
        let worst = mine.map(\.severity).max(by: { $0.rank < $1.rank })
        let tint = worst?.color ?? (checked ? Brand.ok : Brand.linkBlue)
        return Button { openZone = zone } label: {
            HStack(spacing: 12) {
                Image(systemName: zone.symbol)
                    .font(.system(size: 17, weight: .semibold))
                    .foregroundColor(tint)
                    .frame(width: 40, height: 40)
                    .background(tint.opacity(0.12))
                    .clipShape(RoundedRectangle(cornerRadius: 11, style: .continuous))
                VStack(alignment: .leading, spacing: 2) {
                    Text(zone.label).font(.body.weight(.semibold)).foregroundColor(Brand.navy)
                    Text(mine.isEmpty ? (checked ? "Checked · \(zone.items.count) items OK" : zone.summary) : mine.map { $0.itemLabel }.joined(separator: ", "))
                        .font(.footnote)
                        .foregroundColor(mine.isEmpty ? Brand.muted : tint)
                        .lineLimit(2)
                        .multilineTextAlignment(.leading)
                }
                Spacer(minLength: 6)
                if !mine.isEmpty {
                    Text("\(mine.count)")
                        .font(.caption.weight(.heavy))
                        .foregroundColor(.white)
                        .frame(minWidth: 24, minHeight: 24)
                        .background(tint)
                        .clipShape(Circle())
                } else if checked {
                    Image(systemName: "checkmark.circle.fill").font(.title3).foregroundColor(Brand.ok)
                } else {
                    Image(systemName: "chevron.right").font(.caption.weight(.bold)).foregroundColor(Brand.muted.opacity(0.6))
                }
            }
            .padding(12)
            .cardSurface()
        }
        .buttonStyle(.plain)
    }

    private func searchResults(_ catalog: MaintenanceCatalog) -> some View {
        let q = search.lowercased().trimmingCharacters(in: .whitespaces)
        let hits: [SearchHit] = zones.flatMap { zone in
            zone.items
                .filter { item in
                    item.label.lowercased().contains(q)
                        || (item.detail?.lowercased().contains(q) ?? false)
                        || item.defects.contains { $0.label.lowercased().contains(q) }
                }
                .map { SearchHit(zone: zone, item: $0) }
        }
        return VStack(alignment: .leading, spacing: 10) {
            if hits.isEmpty {
                EmptyNote(title: "Nothing matches", detail: "Try another word, or pick the area on the truck.")
            }
            ForEach(Array(hits.prefix(40))) { hit in
                let zone = hit.zone
                let item = hit.item
                Button {
                    editing = DefectEditorTarget(zone: zone, item: item, existing: nil)
                } label: {
                    HStack(spacing: 12) {
                        Image(systemName: zone.symbol).foregroundColor(Brand.linkBlue).frame(width: 28)
                        VStack(alignment: .leading, spacing: 2) {
                            Text(item.label).font(.subheadline.weight(.semibold)).foregroundColor(Brand.navy)
                            Text(zone.label).font(.caption).foregroundColor(Brand.muted)
                        }
                        Spacer()
                        Label("Defect", systemImage: "plus.circle.fill")
                            .font(.caption.weight(.bold))
                            .foregroundColor(Brand.danger)
                    }
                    .padding(12)
                    .cardSurface()
                }
                .buttonStyle(.plain)
            }
        }
    }

    // MARK: Step 3 — review and sign

    private var signStep: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 16) {
                if let submitError { ErrorBanner(message: submitError) }

                if walkedCount < zones.count {
                    Banner(
                        kind: .warning,
                        title: "\(zones.count - walkedCount) \(zones.count - walkedCount == 1 ? "area" : "areas") not checked",
                        message: "They'll show as not inspected on the report. Go back to the walk-around to check them."
                    )
                }

                SectionTitle(text: defects.isEmpty ? "No defects found" : "\(defects.count) \(defects.count == 1 ? "defect" : "defects") to report")
                if defects.isEmpty {
                    Card {
                        HStack(spacing: 12) {
                            Image(systemName: "checkmark.seal.fill").font(.largeTitle).foregroundColor(Brand.ok)
                            Text("Every area you checked is in good order. The report will say so, and no ticket is opened.")
                                .font(.subheadline)
                                .foregroundColor(Brand.ink)
                        }
                    }
                } else {
                    ForEach(defects.sorted { $0.severity.rank > $1.severity.rank }) { defect in
                        DraftDefectCard(defect: defect, uploader: uploader) {
                            if let zone = catalog?.zone(defect.zoneId), let item = zone.items.first(where: { $0.id == defect.itemId }) {
                                editing = DefectEditorTarget(zone: zone, item: item, existing: defect)
                            }
                        }
                    }
                }

                SectionTitle(text: "Photos of the whole unit (optional)")
                MaintenancePhotoStrip(photos: $reportPhotos, uploader: uploader, limit: 8, prompt: "Front, both sides, rear: helpful if anything is disputed later.")

                FieldLabel(text: "Notes for the shop (optional)")
                FieldBox {
                    TextField("Anything else they should know", text: $notes, axis: .vertical)
                        .lineLimit(2...5)
                }

                SectionTitle(text: "Certify")
                Card {
                    Toggle(isOn: Binding(get: { safeToOperate && !hasOutOfService }, set: { safeToOperate = $0 })) {
                        VStack(alignment: .leading, spacing: 2) {
                            Text("Safe to operate").font(.body.weight(.semibold)).foregroundColor(Brand.navy)
                            Text(hasOutOfService
                                ? "An out-of-service defect is on this report, so it can't be run until it's repaired."
                                : "Turn off if this truck shouldn't move until it's fixed.")
                                .font(.footnote)
                                .foregroundColor(hasOutOfService ? Brand.danger : Brand.muted)
                        }
                    }
                    .tint(Brand.ok)
                    .disabled(hasOutOfService)

                    Divider()

                    Text(defects.isEmpty
                        ? "I inspected this vehicle and found no defect that would affect safe operation or cause a breakdown."
                        : "I inspected this vehicle and the defects above could affect safe operation or cause a breakdown.")
                        .font(.footnote)
                        .foregroundColor(Brand.ink)

                    FieldLabel(text: "Sign with your full name")
                    FieldBox(problem: signature.trimmingCharacters(in: .whitespaces).count < 2 && submitError != nil) {
                        TextField("Your name", text: $signature)
                            .font(.system(size: 22, weight: .regular, design: .serif).italic())
                            .textInputAutocapitalization(.words)
                            .autocorrectionDisabled()
                    }
                    Text("Signed \(Format.dateTime(Date())) · 49 CFR 396.11")
                        .font(.caption2)
                        .foregroundColor(Brand.muted)
                }
            }
            .padding(16)
            .padding(.bottom, 90)
        }
        .scrollDismissesKeyboard(.interactively)
    }

    // MARK: Bottom bar

    private var bottomBar: some View {
        BottomBar {
            HStack(spacing: 10) {
                if step != .unit {
                    Button {
                        withAnimation { step = Step(rawValue: step.rawValue - 1) ?? .unit }
                    } label: {
                        Image(systemName: "chevron.left").font(.headline)
                    }
                    .buttonStyle(SecondaryButtonStyle())
                    .frame(width: 64)
                    .accessibilityLabel("Back")
                }
                switch step {
                case .unit:
                    Button("Start Walk-around") { withAnimation { step = .walkaround } }
                        .buttonStyle(PrimaryButtonStyle())
                        .disabled(!unitIsReady)
                case .walkaround:
                    Button(defects.isEmpty ? "Review and Sign" : "Review \(defects.count) \(defects.count == 1 ? "Defect" : "Defects")") {
                        withAnimation { step = .sign }
                    }
                    .buttonStyle(PrimaryButtonStyle())
                case .sign:
                    Button {
                        Task { await submit() }
                    } label: {
                        if submitting {
                            HStack(spacing: 8) { ProgressView().tint(.white); Text(uploader.isBusy ? "Sending photos…" : "Filing…") }
                        } else {
                            Text(defects.isEmpty ? "File Inspection" : "File and Open Ticket")
                        }
                    }
                    .buttonStyle(PrimaryButtonStyle())
                    .disabled(submitting || signature.trimmingCharacters(in: .whitespaces).count < 2)
                }
            }
        }
    }

    private var unitIsReady: Bool {
        ![tractor, chassisNumber, container].allSatisfy { $0.trimmingCharacters(in: .whitespaces).isEmpty }
    }

    // MARK: Actions

    private func start() async {
        if tractor.isEmpty, let value = defaults?.tractorNumber { tractor = value }
        if chassisNumber.isEmpty, let value = defaults?.chassisNumber { chassisNumber = value }
        if container.isEmpty, let value = defaults?.containerNumber { container = value }
        if signature.isEmpty { signature = defaults?.signatureName ?? "" }
        await loadCatalog()
    }

    private func loadCatalog() async {
        guard let api = model.api else { return }
        loadError = nil
        do {
            catalog = try await MaintenanceAPI.catalog(api)
        } catch {
            loadError = model.handle(error)
        }
    }

    private func upsert(_ defect: DraftDefect) {
        if let index = defects.firstIndex(where: { $0.id == defect.id }) {
            defects[index] = defect
        } else {
            defects.append(defect)
        }
    }

    private func submit() async {
        guard let api = model.api else { return }
        submitting = true
        submitError = nil
        defer { submitting = false }

        uploader.retryFailed(api: api)
        await uploader.settle()
        guard let reportPhotoIds = uploader.serverIds(reportPhotos) else {
            submitError = "Some photos haven't uploaded. Check your signal and try again."
            return
        }
        var defectBodies: [NewMaintenanceReportBody.Defect] = []
        for defect in defects {
            guard let ids = uploader.serverIds(defect.photos) else {
                submitError = "Photos on \(defect.itemLabel) haven't uploaded. Check your signal and try again."
                return
            }
            defectBodies.append(.init(
                itemId: defect.itemId,
                position: defect.position,
                defect: defect.defect,
                severity: defect.severity.rawValue,
                notes: defect.notes.trimmingCharacters(in: .whitespacesAndNewlines),
                photoIds: ids
            ))
        }

        let fix = await LocationFix.shared.current()
        let body = NewMaintenanceReportBody(
            id: reportId,
            inspectionType: kind.rawValue,
            inspectedAt: ISO8601DateFormatter().string(from: Date()),
            tractorNumber: tractor.trimmingCharacters(in: .whitespaces),
            chassisNumber: chassisNumber.trimmingCharacters(in: .whitespaces),
            containerNumber: container.trimmingCharacters(in: .whitespaces),
            odometer: Int(odometer.filter(\.isNumber)),
            locationText: location.trimmingCharacters(in: .whitespaces),
            latitude: fix?.latitude,
            longitude: fix?.longitude,
            zonesChecked: Array(checkedZones),
            safeToOperate: safeToOperate && !hasOutOfService,
            signatureName: signature.trimmingCharacters(in: .whitespaces),
            notes: notes.trimmingCharacters(in: .whitespacesAndNewlines),
            reportPhotoIds: reportPhotoIds,
            defects: defectBodies
        )

        do {
            let detail: MaintenanceDetail = try await api.post("/api/maintenance/reports", body: body, patient: true)
            UINotificationFeedbackGenerator().notificationOccurred(.success)
            onFiled(detail)
            dismiss()
        } catch {
            submitError = model.handle(error)
        }
    }
}

// MARK: - Pieces

private struct SearchHit: Identifiable {
    let zone: MaintenanceCatalog.Zone
    let item: MaintenanceCatalog.Item
    var id: String { item.id }
}

private struct StepHeader: View {
    let step: MaintenanceInspectionView.Step

    var body: some View {
        HStack(spacing: 8) {
            ForEach(MaintenanceInspectionView.Step.allCases, id: \.rawValue) { s in
                let done = s.rawValue < step.rawValue
                let current = s == step
                HStack(spacing: 6) {
                    ZStack {
                        Circle().fill(current || done ? Brand.linkBlue : Brand.line)
                        if done {
                            Image(systemName: "checkmark").font(.system(size: 10, weight: .heavy)).foregroundColor(.white)
                        } else {
                            Text("\(s.rawValue + 1)").font(.system(size: 11, weight: .bold)).foregroundColor(current ? .white : Brand.muted)
                        }
                    }
                    .frame(width: 22, height: 22)
                    Text(s.title)
                        .font(.caption.weight(current ? .bold : .semibold))
                        .foregroundColor(current ? Brand.navy : Brand.muted)
                }
                if s != .sign {
                    Rectangle().fill(done ? Brand.linkBlue : Brand.line).frame(height: 2).frame(maxWidth: .infinity)
                }
            }
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 10)
        .background(Brand.paper)
        .overlay(alignment: .bottom) { Divider() }
    }
}

private struct ProgressRing: View {
    let progress: Double

    var body: some View {
        ZStack {
            Circle().stroke(Brand.line, lineWidth: 5)
            Circle()
                .trim(from: 0, to: progress)
                .stroke(progress >= 1 ? Brand.ok : Brand.linkBlue, style: StrokeStyle(lineWidth: 5, lineCap: .round))
                .rotationEffect(.degrees(-90))
            Text("\(Int((progress * 100).rounded()))%")
                .font(.system(size: 10, weight: .bold))
                .foregroundColor(Brand.navy)
        }
        .animation(.easeInOut, value: progress)
    }
}

private struct Legend: View {
    var body: some View {
        HStack(spacing: 14) {
            item(Brand.linkBlue, "To check", ring: true)
            item(Brand.ok, "Good")
            item(MaintenanceSeverity.major.color, "Repair")
            item(Brand.danger, "Out of service")
        }
        .font(.caption2.weight(.semibold))
        .foregroundColor(Brand.muted)
    }

    private func item(_ color: Color, _ text: String, ring: Bool = false) -> some View {
        HStack(spacing: 5) {
            if ring {
                Circle().stroke(color, lineWidth: 2).frame(width: 9, height: 9)
            } else {
                Circle().fill(color).frame(width: 9, height: 9)
            }
            Text(text)
        }
    }
}

/// A defect on the review step, tap to edit.
private struct DraftDefectCard: View {
    let defect: DraftDefect
    @ObservedObject var uploader: PhotoUploader
    let onEdit: () -> Void

    var body: some View {
        Button(action: onEdit) {
            HStack(alignment: .top, spacing: 12) {
                RoundedRectangle(cornerRadius: 2).fill(defect.severity.color).frame(width: 4)
                VStack(alignment: .leading, spacing: 4) {
                    Text(defect.zoneLabel.uppercased()).font(.system(size: 10, weight: .bold)).tracking(0.6).foregroundColor(Brand.muted)
                    Text([defect.itemLabel, defect.position].compactMap { $0 }.joined(separator: " · "))
                        .font(.subheadline.weight(.semibold))
                        .foregroundColor(Brand.navy)
                        .multilineTextAlignment(.leading)
                    Text(defect.defect).font(.subheadline).foregroundColor(Brand.ink).multilineTextAlignment(.leading)
                    HStack(spacing: 8) {
                        StatusPill(text: defect.severity.label, color: defect.severity.color)
                        if !defect.photos.isEmpty {
                            Label("\(defect.photos.count)", systemImage: "camera.fill").font(.caption.weight(.bold)).foregroundColor(Brand.muted)
                        }
                    }
                }
                Spacer(minLength: 0)
                if let first = defect.photos.first {
                    Image(uiImage: first.image)
                        .resizable()
                        .scaledToFill()
                        .frame(width: 56, height: 56)
                        .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
                }
            }
            .padding(12)
            .cardSurface()
        }
        .buttonStyle(.plain)
    }
}

// MARK: - One area's checklist

/// Every checkpoint in one area of the truck. Anything not written up is
/// recorded as OK when the driver taps Done.
struct ZoneChecklistView: View {
    let zone: MaintenanceCatalog.Zone
    let catalog: MaintenanceCatalog
    @Binding var defects: [DraftDefect]
    @ObservedObject var uploader: PhotoUploader
    let onDone: () -> Void

    @State private var editing: DefectEditorTarget?

    private var mine: [DraftDefect] { defects.filter { $0.zoneId == zone.id } }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 12) {
                HStack(spacing: 12) {
                    Image(systemName: zone.symbol)
                        .font(.system(size: 22, weight: .semibold))
                        .foregroundColor(.white)
                        .frame(width: 52, height: 52)
                        .background(Brand.linkBlue)
                        .clipShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
                    VStack(alignment: .leading, spacing: 2) {
                        Text(zone.label).font(.title3.weight(.bold)).foregroundColor(Brand.navy)
                        Text(zone.summary).font(.footnote).foregroundColor(Brand.muted)
                    }
                }
                .padding(.bottom, 4)

                Text("Check each item. Tap Defect on anything that's wrong; everything else is recorded as OK.")
                    .font(.footnote)
                    .foregroundColor(Brand.muted)

                ForEach(zone.items) { item in
                    itemRow(item)
                }
            }
            .padding(16)
            .padding(.bottom, 90)
        }
        .screenBackground()
        .navigationTitle(zone.label)
        .navigationBarTitleDisplayMode(.inline)
        .lightBar()
        .safeAreaInset(edge: .bottom) {
            BottomBar {
                Button {
                    UINotificationFeedbackGenerator().notificationOccurred(.success)
                    onDone()
                } label: {
                    Label(
                        mine.isEmpty ? "All \(zone.items.count) Items OK" : "Done · \(mine.count) \(mine.count == 1 ? "Defect" : "Defects")",
                        systemImage: mine.isEmpty ? "checkmark.circle.fill" : "checkmark"
                    )
                }
                .buttonStyle(PrimaryButtonStyle())
            }
        }
        .sheet(item: $editing) { target in
            DefectEditorSheet(target: target, catalog: catalog, uploader: uploader) { saved in
                if let index = defects.firstIndex(where: { $0.id == saved.id }) {
                    defects[index] = saved
                } else {
                    defects.append(saved)
                }
            } onDelete: { id in
                defects.removeAll { $0.id == id }
            }
            .sheetChrome()
        }
    }

    private func itemRow(_ item: MaintenanceCatalog.Item) -> some View {
        let found = defects.filter { $0.itemId == item.id }
        return VStack(alignment: .leading, spacing: 10) {
            HStack(alignment: .top, spacing: 12) {
                Image(systemName: found.isEmpty ? "checkmark.circle" : "exclamationmark.triangle.fill")
                    .font(.system(size: 20, weight: .semibold))
                    .foregroundColor(found.isEmpty ? Brand.ok.opacity(0.7) : (found.map(\.severity).max { $0.rank < $1.rank }?.color ?? Brand.danger))
                    .frame(width: 24)
                VStack(alignment: .leading, spacing: 2) {
                    Text(item.label).font(.subheadline.weight(.semibold)).foregroundColor(Brand.navy)
                    if let detail = item.detail {
                        Text(detail).font(.caption).foregroundColor(Brand.muted)
                    }
                }
                Spacer(minLength: 8)
                Button {
                    editing = DefectEditorTarget(zone: zone, item: item, existing: nil)
                } label: {
                    Label("Defect", systemImage: "plus")
                        .font(.caption.weight(.bold))
                        .padding(.horizontal, 10)
                        .frame(minHeight: 34)
                        .foregroundColor(Brand.danger)
                        .background(Brand.danger.opacity(0.1))
                        .clipShape(Capsule())
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Report a defect on \(item.label)")
            }
            ForEach(found) { defect in
                Button {
                    editing = DefectEditorTarget(zone: zone, item: item, existing: defect)
                } label: {
                    HStack(spacing: 8) {
                        Circle().fill(defect.severity.color).frame(width: 8, height: 8)
                        Text([defect.position, defect.defect].compactMap { $0 }.joined(separator: " · "))
                            .font(.footnote.weight(.semibold))
                            .foregroundColor(Brand.navy)
                            .multilineTextAlignment(.leading)
                        Spacer()
                        if !defect.photos.isEmpty {
                            Label("\(defect.photos.count)", systemImage: "camera.fill").font(.caption2.weight(.bold)).foregroundColor(Brand.muted)
                        }
                        Image(systemName: "pencil").font(.caption.weight(.bold)).foregroundColor(Brand.linkBlue)
                    }
                    .padding(10)
                    .background(defect.severity.color.opacity(0.08))
                    .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
                }
                .buttonStyle(.plain)
                .padding(.leading, 36)
            }
        }
        .padding(12)
        .cardSurface()
    }
}

// MARK: - Writing up one defect

struct DefectEditorTarget: Identifiable {
    let id = UUID()
    let zone: MaintenanceCatalog.Zone
    let item: MaintenanceCatalog.Item
    let existing: DraftDefect?
}

/// Pick what's wrong from the presets (or write it), where it is, how bad,
/// a note, and photos.
struct DefectEditorSheet: View {
    @Environment(\.dismiss) private var dismiss
    let target: DefectEditorTarget
    let catalog: MaintenanceCatalog
    @ObservedObject var uploader: PhotoUploader
    let onSave: (DraftDefect) -> Void
    let onDelete: (UUID) -> Void

    @State private var preset: String?
    @State private var custom = ""
    @State private var position: String?
    @State private var severity: MaintenanceSeverity = .major
    @State private var notes = ""
    @State private var photos: [DraftPhoto] = []
    @State private var draftId = UUID()
    @State private var loaded = false

    private static let other = "__other__"

    private var positions: [String] { catalog.positions(for: target.item) }
    private var usesAxlePicker: Bool {
        ["steerWheel", "driveWheel", "driveWheelEnd", "tractorBrake", "chassisWheel", "chassisWheelEnd"].contains(target.item.positions ?? "")
    }
    private var defectText: String {
        preset == Self.other ? custom.trimmingCharacters(in: .whitespacesAndNewlines) : (preset ?? "")
    }
    private var canSave: Bool { defectText.count >= 2 }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 18) {
                    VStack(alignment: .leading, spacing: 4) {
                        Text(target.zone.label.uppercased()).font(.system(size: 10, weight: .bold)).tracking(0.7).foregroundColor(Brand.muted)
                        Text(target.item.label).font(.title3.weight(.bold)).foregroundColor(Brand.navy)
                        if let detail = target.item.detail {
                            Text(detail).font(.footnote).foregroundColor(Brand.muted)
                        }
                    }

                    SectionTitle(text: "What's wrong")
                    VStack(spacing: 8) {
                        ForEach(target.item.defects) { option in
                            presetRow(option)
                        }
                        presetRow(nil)
                        if preset == Self.other {
                            FieldBox {
                                TextField("Describe the defect", text: $custom, axis: .vertical)
                                    .lineLimit(1...3)
                            }
                        }
                    }

                    if !positions.isEmpty {
                        SectionTitle(text: "Where")
                        if usesAxlePicker {
                            AxlePositionPicker(positions: positions, selection: $position)
                            if let position {
                                Text(position).font(.footnote.weight(.semibold)).foregroundColor(Brand.linkBlue)
                            }
                        } else {
                            PositionChips(options: positions, selection: $position)
                        }
                    }

                    SectionTitle(text: "How serious")
                    VStack(spacing: 8) {
                        ForEach(MaintenanceSeverity.allCases) { level in
                            Button { severity = level } label: {
                                HStack(spacing: 12) {
                                    Image(systemName: level.symbol).font(.title3).foregroundColor(level.color)
                                    VStack(alignment: .leading, spacing: 1) {
                                        Text(level.label).font(.subheadline.weight(.bold)).foregroundColor(Brand.navy)
                                        Text(level.detail).font(.caption).foregroundColor(Brand.muted)
                                    }
                                    Spacer()
                                    Image(systemName: severity == level ? "largecircle.fill.circle" : "circle")
                                        .font(.title3)
                                        .foregroundColor(severity == level ? level.color : Brand.line)
                                }
                                .padding(12)
                                .background(severity == level ? level.color.opacity(0.08) : Brand.paper)
                                .clipShape(RoundedRectangle(cornerRadius: Brand.controlRadius, style: .continuous))
                                .overlay(
                                    RoundedRectangle(cornerRadius: Brand.controlRadius, style: .continuous)
                                        .stroke(severity == level ? level.color : Brand.line, lineWidth: severity == level ? 2 : 1)
                                )
                            }
                            .buttonStyle(.plain)
                        }
                    }

                    Group {
                        SectionTitle(text: "Photos")
                        MaintenancePhotoStrip(photos: $photos, uploader: uploader)

                        FieldLabel(text: "Notes (optional)")
                        FieldBox {
                            TextField("Size, sound, smell, how long it's been like this…", text: $notes, axis: .vertical)
                                .lineLimit(2...5)
                        }

                        if target.existing != nil {
                            Button("Remove This Defect", role: .destructive) {
                                onDelete(draftId)
                                dismiss()
                            }
                            .buttonStyle(DangerTextButtonStyle())
                        }
                    }
                }
                .padding(16)
                .padding(.bottom, 90)
            }
            .scrollDismissesKeyboard(.interactively)
            .screenBackground()
            .navigationTitle(target.existing == nil ? "Report a Defect" : "Edit Defect")
            .navigationBarTitleDisplayMode(.inline)
            .lightBar()
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
            }
            .safeAreaInset(edge: .bottom) {
                BottomBar {
                    Button(target.existing == nil ? "Add Defect" : "Save Defect") { save() }
                        .buttonStyle(PrimaryButtonStyle())
                        .disabled(!canSave)
                }
            }
            .onAppear(perform: load)
        }
    }

    private func presetRow(_ option: MaintenanceCatalog.DefectPreset?) -> some View {
        let key = option?.label ?? Self.other
        let on = preset == key
        let color = option?.severity.color ?? Brand.muted
        return Button {
            preset = key
            if let option { severity = option.severity }
        } label: {
            HStack(spacing: 10) {
                Circle().fill(color).frame(width: 9, height: 9)
                Text(option?.label ?? "Something else…")
                    .font(.subheadline.weight(on ? .semibold : .regular))
                    .foregroundColor(Brand.navy)
                    .multilineTextAlignment(.leading)
                Spacer()
                if let option, option.severity == .oos {
                    Text("OOS").font(.system(size: 9, weight: .heavy)).foregroundColor(Brand.danger)
                        .padding(.horizontal, 6).padding(.vertical, 2)
                        .background(Brand.danger.opacity(0.1)).clipShape(Capsule())
                }
                Image(systemName: on ? "checkmark.circle.fill" : "circle")
                    .foregroundColor(on ? Brand.linkBlue : Brand.line)
            }
            .padding(.horizontal, 12)
            .frame(minHeight: 46)
            .background(on ? Brand.skyWash : Brand.paper)
            .clipShape(RoundedRectangle(cornerRadius: 11, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 11, style: .continuous).stroke(on ? Brand.linkBlue : Brand.line))
        }
        .buttonStyle(.plain)
    }

    private func load() {
        guard !loaded else { return }
        loaded = true
        guard let existing = target.existing else { return }
        draftId = existing.id
        if target.item.defects.contains(where: { $0.label == existing.defect }) {
            preset = existing.defect
        } else {
            preset = Self.other
            custom = existing.defect
        }
        position = existing.position
        severity = existing.severity
        notes = existing.notes
        photos = existing.photos
    }

    private func save() {
        var defect = target.existing ?? DraftDefect(
            zoneId: target.zone.id,
            itemId: target.item.id,
            itemLabel: target.item.label,
            zoneLabel: target.zone.label,
            position: nil,
            defect: "",
            severity: severity,
            notes: "",
            photos: []
        )
        defect.position = position
        defect.defect = defectText
        defect.severity = severity
        defect.notes = notes
        defect.photos = photos
        UIImpactFeedbackGenerator(style: .medium).impactOccurred()
        onSave(defect)
        dismiss()
    }
}

/// Chips that wrap onto as many lines as they need.
struct PositionChips: View {
    let options: [String]
    @Binding var selection: String?

    var body: some View {
        FlowLayout(spacing: 8) {
            ForEach(options, id: \.self) { option in
                let on = selection == option
                Button { selection = on ? nil : option } label: {
                    Text(option)
                        .font(.subheadline.weight(.semibold))
                        .padding(.horizontal, 14)
                        .frame(minHeight: 40)
                        .foregroundColor(on ? .white : Brand.navy)
                        .background(on ? Brand.navy : Brand.paper)
                        .clipShape(Capsule())
                        .overlay(Capsule().stroke(on ? Brand.navy : Brand.line))
                }
                .buttonStyle(.plain)
                .accessibilityAddTraits(on ? .isSelected : [])
            }
        }
    }
}

/// A simple wrapping layout (iOS 16 `Layout`).
struct FlowLayout: Layout {
    var spacing: CGFloat = 8

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let width = proposal.width ?? .infinity
        var x: CGFloat = 0, y: CGFloat = 0, rowHeight: CGFloat = 0, widest: CGFloat = 0
        for view in subviews {
            let size = view.sizeThatFits(.unspecified)
            if x > 0 && x + size.width > width {
                x = 0
                y += rowHeight + spacing
                rowHeight = 0
            }
            x += size.width + spacing
            widest = max(widest, x - spacing)
            rowHeight = max(rowHeight, size.height)
        }
        return CGSize(width: proposal.width ?? widest, height: y + rowHeight)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        var x = bounds.minX, y = bounds.minY, rowHeight: CGFloat = 0
        for view in subviews {
            let size = view.sizeThatFits(.unspecified)
            if x > bounds.minX && x + size.width > bounds.maxX {
                x = bounds.minX
                y += rowHeight + spacing
                rowHeight = 0
            }
            view.place(at: CGPoint(x: x, y: y), proposal: ProposedViewSize(size))
            x += size.width + spacing
            rowHeight = max(rowHeight, size.height)
        }
    }
}
