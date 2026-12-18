import SwiftUI

/// The driver's trips, newest day first.
struct TripsView: View {
    @EnvironmentObject private var model: AppModel

    @State private var trips: [TripListItem] = []
    @State private var dayStarts: [DayStart] = []
    @State private var gapAnswers: [String: String] = [:]
    @State private var loading = true
    @State private var errorMessage: String?
    @State private var showingCalendar = false
    @State private var pickedDay: Date?
    /// Earlier days the driver opened; all start folded.
    @State private var openDays: Set<Date> = []
    @State private var openedTrip: OpenedTrip?
    @State private var recordingTrip: ManualTripContext?
    @State private var showingFuelReceipts = false
    @ObservedObject private var rootTap = TabRootTap.shared
    @State private var path = NavigationPath()

    /// Gaps by the later trip. The list is newest first, so each is shown
    /// directly below that trip, between it and the earlier one.
    private var gapsByNextTrip: [String: TripGap] {
        Dictionary(TripGap.find(in: trips, dayStarts: dayStarts).map { ($0.nextTripId, $0) }, uniquingKeysWith: { first, _ in first })
    }

    /// A day's cards, newest first, each with the break before it underneath.
    @ViewBuilder
    private func entryCards(_ entries: [TripEntry], gaps: [String: TripGap]) -> some View {
        ForEach(entries) { entry in
            switch entry {
            case .single(let trip):
                NavigationLink(value: trip) {
                    TripRow(trip: trip)
                }
                .buttonStyle(.plain)
            case .swap(let empty, let load):
                NavigationLink(value: SwapPair(empty: empty, load: load)) {
                    SwapRow(empty: empty, load: load)
                }
                .buttonStyle(.plain)
            }
            // Newest first, so the break between a trip and the one
            // before it sits underneath: older drop-off → this pickup.
            ForEach(entry.gapTrips.compactMap { gaps[$0.id] }) { gap in
                GapCard(
                    gap: gap,
                    answer: gapAnswers[gap.id],
                    onBobtail: { recordingTrip = ManualTripContext(gap: gap, kind: "BOBTAIL") },
                    onRecordMissing: { recordingTrip = ManualTripContext(gap: gap) }
                )
            }
        }
    }

    private var days: [(day: Date, trips: [TripEntry])] {
        let calendar = Calendar.current
        let grouped = Dictionary(grouping: TripEntry.build(from: trips)) { calendar.startOfDay(for: $0.day) }
        return grouped.keys.sorted(by: >).map { key in
            (key, (grouped[key] ?? []).sorted { $0.day > $1.day })
        }
    }

    /// In calendar view, one chosen day; otherwise every day.
    private var shownDays: [(day: Date, trips: [TripEntry])] {
        guard showingCalendar, let pickedDay else { return showingCalendar ? [] : days }
        let calendar = Calendar.current
        return days.filter { calendar.isDate($0.day, inSameDayAs: pickedDay) }
    }

    var body: some View {
        NavigationStack(path: $path) {
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 10) {
                    PageHeader("Trips") {
                        Menu {
                            Button {
                                recordingTrip = ManualTripContext(gap: nil)
                            } label: {
                                Label("Record a Trip", systemImage: "plus")
                            }
                            Button {
                                showingCalendar.toggle()
                                if !showingCalendar { pickedDay = nil }
                            } label: {
                                Label(
                                    showingCalendar ? "Show the List" : "Show a Calendar",
                                    systemImage: showingCalendar ? "list.bullet" : "calendar"
                                )
                            }
                            Button {
                                showingFuelReceipts = true
                            } label: {
                                Label("Fuel Receipts", systemImage: "fuelpump.fill")
                            }
                        } label: {
                            Image(systemName: "line.3.horizontal")
                        }
                        .buttonStyle(IconButtonStyle())
                        .accessibilityLabel("More options")
                    }

                    if showingCalendar {
                        DayPickerCalendar(days: Set(days.map(\.day)), selected: $pickedDay)
                    }

                    if let errorMessage { ErrorBanner(message: errorMessage) }

                    if !loading && trips.isEmpty && errorMessage == nil {
                        EmptyNote(title: "No trips yet", detail: "Trips appear here once you confirm a pickup.")
                    }

                    if showingCalendar && pickedDay == nil {
                        Text("Pick a day with a dot to see its trips.")
                            .font(.footnote)
                            .foregroundColor(Brand.muted)
                    } else if showingCalendar && shownDays.isEmpty {
                        EmptyNote(title: "No trips this day", detail: "Nothing was picked up or dropped off on this date.")
                    }

                    let gaps = gapsByNextTrip
                    ForEach(shownDays, id: \.day) { group in
                        // Today lies open; earlier days fold into one card each
                        // (a picked calendar day opens on its own).
                        if Calendar.current.isDateInToday(group.day) || showingCalendar {
                            SectionTitle(text: Format.day(group.day))
                            entryCards(group.trips, gaps: gaps)
                        } else {
                            DayFold(
                                day: group.day,
                                tripCount: group.trips.compactMap(\.trip).count,
                                isOpen: Binding(
                                    get: { openDays.contains(group.day) },
                                    set: { open in
                                        if open { openDays.insert(group.day) } else { openDays.remove(group.day) }
                                    }
                                )
                            ) {
                                entryCards(group.trips, gaps: gaps)
                            }
                        }
                    }
                }
                .padding(16)
            }
            .screenBackground()
            .overlay { if loading && trips.isEmpty { ProgressView() } }
            .brandScreen()
            .navigationDestination(for: TripListItem.self) { trip in
                TripDetailView(tripId: trip.id, onChanged: { Task { await load() } })
            }
            .navigationDestination(for: SwapPair.self) { pair in
                SwapDetailView(pair: pair, onChanged: { Task { await load() } })
            }
            .navigationDestination(isPresented: $showingFuelReceipts) {
                FuelReceiptsView()
            }
            .sheet(item: $openedTrip) { opened in
                NavigationStack {
                    TripDetailView(tripId: opened.id, onChanged: { Task { await load() } })
                        .toolbar {
                            ToolbarItem(placement: .cancellationAction) {
                                Button("Done") { openedTrip = nil }
                            }
                        }
                }
                .sheetChrome()
            }
            .sheet(item: $recordingTrip) { context in
                ManualTripEntrySheet(gap: context.gap, startKind: context.kind) { tripId in
                    recordingTrip = nil
                    openedTrip = OpenedTrip(id: tripId)
                    Task { await load() }
                }
                .sheetChrome()
            }
            .refreshable { await load() }
            .task { await load() }
            .onChange(of: rootTap.event) { event in
                // Tapping Trips again while already on Trips pops back to it.
                guard event?.screen == AnyHashable(MainTabs.Screen.trips) else { return }
                path = NavigationPath()
                showingFuelReceipts = false
            }
        }
    }

    private func load() async {
        guard let api = model.api else { return }
        do {
            let list: TripList = try await api.get("/api/trips", query: ["limit": "200"])
            trips = list.items
            dayStarts = list.dayStarts ?? []
            gapAnswers = Dictionary(
                (list.gapResolutions ?? []).map { ("\($0.priorTripId):\($0.nextTripId)", $0.resolution) },
                uniquingKeysWith: { _, last in last }
            )
            errorMessage = nil
        } catch {
            errorMessage = model.handle(error)
        }
        loading = false
    }

    /// A trip just opened from a gap resolution, so it can be shown right
    /// away for editing — identified separately from the main trip list's
    /// own navigation so it works whether or not the trip is in `trips` yet.
    private struct OpenedTrip: Identifiable { let id: String }

    /// What to open the manual-trip sheet with: a blank form from the "+"
    /// button, or one pre-filled to fill a specific gap, as a container trip
    /// or as the bobtail the driver says it was.
    private struct ManualTripContext: Identifiable {
        let id = UUID()
        let gap: TripGap?
        var kind = "CONTAINER"
    }
}

/// Formatters for DayFold, kept outside it because it is generic.
private enum DayFoldFormat {
    static let weekday: DateFormatter = {
        let formatter = DateFormatter()
        formatter.setLocalizedDateFormatFromTemplate("EEEE")
        return formatter
    }()

    static let date: DateFormatter = {
        let formatter = DateFormatter()
        formatter.setLocalizedDateFormatFromTemplate("MMMdyyyy")
        return formatter
    }()
}

/// An earlier day folded into one card: the weekday and date with its trip
/// count, opening to show that day's cards. Folded each time the page opens.
private struct DayFold<Content: View>: View {
    let day: Date
    let tripCount: Int
    @Binding var isOpen: Bool
    @ViewBuilder let content: () -> Content

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            Button {
                withAnimation(.easeInOut(duration: 0.2)) { isOpen.toggle() }
            } label: {
                HStack(spacing: 12) {
                    VStack(alignment: .leading, spacing: 2) {
                        Text(DayFoldFormat.weekday.string(from: day))
                            .font(.headline)
                            .foregroundColor(Brand.navy)
                        Text(DayFoldFormat.date.string(from: day))
                            .font(.footnote)
                            .foregroundColor(Brand.muted)
                    }
                    Spacer(minLength: 8)
                    Text(tripCount == 1 ? "1 trip" : "\(tripCount) trips")
                        .font(.footnote.weight(.semibold))
                        .foregroundColor(Brand.navy)
                        .padding(.horizontal, 10)
                        .padding(.vertical, 4)
                        .background(Brand.navy.opacity(0.06))
                        .clipShape(Capsule())
                    Image(systemName: "chevron.down")
                        .font(.footnote.weight(.bold))
                        .foregroundColor(Brand.muted)
                        .rotationEffect(.degrees(isOpen ? 0 : -90))
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityHint(isOpen ? "Hides this day's trips" : "Shows this day's trips")

            if isOpen {
                VStack(alignment: .leading, spacing: 12) { content() }
            }
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Brand.navy.opacity(0.04))
        .clipShape(RoundedRectangle(cornerRadius: Brand.radius + 4, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: Brand.radius + 4, style: .continuous)
                .stroke(Brand.line, lineWidth: 1)
        )
    }
}

/// Asks about a break between two trips, or shows the bobtail that explains
/// it. Both answers open Record a Trip, filled in as far as the gap allows.
private struct GapCard: View {
    let gap: TripGap
    let answer: String?
    let onBobtail: () -> Void
    let onRecordMissing: () -> Void

    private var isBobtail: Bool { answer == "BOBTAIL" }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack {
                Label(isBobtail ? "Bobtail" : "Missing trip", systemImage: isBobtail ? "box.truck" : "questionmark.circle.fill")
                    .font(.subheadline.weight(.bold))
                    .foregroundColor(isBobtail ? Brand.navy : Brand.warn)
                Spacer()
                if isBobtail {
                    Menu {
                        Button("This was a missing trip") { onRecordMissing() }
                    } label: {
                        Image(systemName: "ellipsis")
                            .frame(minWidth: 44, minHeight: 32)
                    }
                    .accessibilityLabel("Bobtail actions")
                }
            }
            HStack(spacing: 8) {
                Text(gap.fromName).lineLimit(1)
                Image(systemName: "arrow.right").font(.caption.weight(.bold))
                Text(gap.toName).lineLimit(1)
            }
            .font(.subheadline)
            .foregroundColor(Brand.ink)
            if !isBobtail {
                Text("The trip before this ended somewhere else. Record the trip that is missing, or the bobtail if you drove there with the tractor alone.")
                    .font(.footnote)
                    .foregroundColor(Brand.muted)
                HStack(spacing: 10) {
                    Button("Record Missing Trip") { onRecordMissing() }
                        .buttonStyle(DarkButtonStyle())
                    Button("It Was a Bobtail Move") { onBobtail() }
                        .buttonStyle(SecondaryButtonStyle())
                }
            }
        }
        .padding(14)
        .frame(maxWidth: .infinity, alignment: .leading)
        .modifier(GapSurface(isBobtail: isBobtail))
    }
}

/// A confirmed bobtail is a plain white card like any trip; an open question
/// stays amber and dashed so it stands out.
private struct GapSurface: ViewModifier {
    let isBobtail: Bool

    func body(content: Content) -> some View {
        if isBobtail {
            content.cardSurface()
        } else {
            content
                .background(Brand.warn.opacity(0.08))
                .clipShape(RoundedRectangle(cornerRadius: Brand.radius, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: Brand.radius, style: .continuous)
                        .stroke(Brand.warn.opacity(0.4), style: StrokeStyle(lineWidth: 1, dash: [5, 4]))
                )
        }
    }
}

/// One card in the list: a trip, or what changed hands at a customer swap.
private enum TripEntry: Identifiable {
    case single(TripListItem)
    case swap(empty: TripListItem, load: TripListItem)

    var id: String {
        switch self {
        case .single(let trip): return trip.id
        case .swap(let empty, let load): return "swap:\(empty.id):\(load.id)"
        }
    }

    /// The trips whose breaks show under this card. A swap's two trips have
    /// cards of their own, so the swap card carries none.
    var gapTrips: [TripListItem] {
        switch self {
        case .single(let trip): return [trip]
        case .swap: return []
        }
    }

    /// The trip itself, for counting a day's trips.
    var trip: TripListItem? {
        if case .single(let trip) = self { return trip }
        return nil
    }

    /// A swap sits just under the load's card: the load is picked up there,
    /// after the empty came in.
    var day: Date {
        switch self {
        case .single(let trip): return trip.day
        case .swap(_, let load): return load.day.addingTimeInterval(-0.001)
        }
    }

    /// Each trip keeps its own card; a swap adds one card between the empty
    /// coming in and the load going out, for the boxes that changed hands.
    static func build(from trips: [TripListItem]) -> [TripEntry] {
        let byId = Dictionary(trips.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
        var paired = Set<String>()
        var entries = trips.map(TripEntry.single)
        for trip in trips where !paired.contains(trip.id) {
            guard let pairId = trip.swapPairTripId, let mate = byId[pairId], mate.swapPairTripId == trip.id else { continue }
            paired.insert(trip.id)
            paired.insert(pairId)
            let tripLoaded = trip.isLoaded ?? false
            let mateLoaded = mate.isLoaded ?? false
            // The loaded half is the load; if both read the same, the later one.
            let tripIsLoad = tripLoaded != mateLoaded ? tripLoaded : trip.day >= mate.day
            entries.append(tripIsLoad ? .swap(empty: mate, load: trip) : .swap(empty: trip, load: mate))
        }
        return entries
    }
}

/// The two halves of a customer swap, as one thing to open.
private struct SwapPair: Hashable {
    let empty: TripListItem
    let load: TripListItem
}

/// What changed hands at a customer swap: the empty dropped and the load
/// picked up. The drives in and out have their own cards; tapping this opens
/// both halves together.
private struct SwapRow: View {
    let empty: TripListItem
    let load: TripListItem

    private var place: String { load.originName ?? empty.destinationName ?? "Customer" }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            Label("Swap at \(place)", systemImage: "arrow.left.arrow.right")
                .font(.subheadline.weight(.bold))
                .foregroundColor(Brand.navy)
                .lineLimit(1)
                .frame(maxWidth: .infinity, alignment: .leading)
                .overlay(alignment: .trailing) {
                    Image(systemName: "chevron.right")
                        .font(.caption2.weight(.bold))
                        .foregroundColor(Brand.muted.opacity(0.5))
                }
            half(empty, verb: "Dropped", symbol: "arrow.down.circle.fill")
            Divider()
            half(load, verb: "Picked up", symbol: "arrow.up.circle.fill")
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 11)
        .frame(maxWidth: .infinity, alignment: .leading)
        .cardSurface()
    }

    private func half(_ trip: TripListItem, verb: String, symbol: String) -> some View {
        HStack(alignment: .center, spacing: 10) {
            Image(systemName: symbol)
                .font(.title3)
                .foregroundColor(Brand.linkBlue)
            VStack(alignment: .leading, spacing: 2) {
                Text(verb.uppercased())
                    .font(.system(size: 10, weight: .bold))
                    .tracking(0.8)
                    .foregroundColor(Brand.muted)
                EquipmentNumber(
                    text: trip.containerNumber.map { Marking.formatContainer($0) } ?? trip.title,
                    font: .system(.subheadline, design: .monospaced),
                    label: "Container",
                    copyOnTap: false,
                    kind: .container
                )
                .lineLimit(1)
                Text(facts(trip))
                    .font(.caption)
                    .foregroundColor(Brand.muted)
                    .lineLimit(1)
            }
            Spacer(minLength: 8)
        }
        .accessibilityElement(children: .combine)
    }

    private func facts(_ trip: TripListItem) -> String {
        var items = [(trip.isLoaded ?? false) ? "Loaded" : "Empty"]
        if let line = Words.line(trip.containerType) { items.append(line) }
        if let chassis = trip.chassisNumber, !chassis.isEmpty { items.append("On \(chassis)") }
        return items.joined(separator: "   ·   ")
    }
}

private struct TripRow: View {
    let trip: TripListItem

    private var title: String {
        if let number = trip.containerNumber, !number.isEmpty { return Marking.formatContainer(number) }
        return trip.title
    }

    /// One scannable line instead of a row of unseparated words.
    private var facts: String {
        var items: [String] = []
        if trip.isBobtail { return "" }
        if !trip.isBareChassis { items.append((trip.isLoaded ?? false) ? "Loaded" : "Empty") }
        if let line = Words.line(trip.containerType) { items.append(line) }
        if let chassis = trip.chassisNumber, !chassis.isEmpty, !trip.isBareChassis { items.append("On \(chassis)") }
        return items.joined(separator: "   ·   ")
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 5) {
            HStack(spacing: 8) {
                if trip.isBobtail {
                    // Same heading as a bobtail between two trips, not a bare "Trip".
                    Label("Bobtail", systemImage: "box.truck")
                        .font(.subheadline.weight(.bold))
                        .foregroundColor(Brand.navy)
                } else {
                    EquipmentNumber(
                        text: title,
                        font: .system(.subheadline, design: .monospaced),
                        label: trip.containerNumber?.isEmpty == false ? "Container" : nil,
                        copyOnTap: false,
                        kind: trip.containerNumber?.isEmpty == false ? .container : .plain
                    )
                    .lineLimit(1)
                }
                Spacer(minLength: 8)
                StatusPill(text: Words.tripStatus(trip.status), color: tripStatusColor(trip.status))
            }
            HStack(spacing: 6) {
                Text(trip.originName ?? "—").lineLimit(1)
                Image(systemName: "arrow.right").font(.caption2.weight(.bold)).foregroundColor(Brand.linkBlue)
                Text(trip.destinationName ?? "No drop-off set").lineLimit(1)
            }
            .font(.footnote.weight(.semibold))
            .foregroundColor(Brand.ink)

            if !facts.isEmpty {
                Text(facts)
                    .font(.caption)
                    .foregroundColor(Brand.muted)
                    .lineLimit(1)
            }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 11)
        .frame(maxWidth: .infinity, alignment: .leading)
        .cardSurface()
        .accessibilityElement(children: .combine)
    }
}

/// One line inside the Actions card: icon, label, chevron — the same shape
/// as the "Time Cards" shortcut on the Trips list, so a handful of utility
/// actions read as one tidy list instead of a stack of loose full-width buttons.
private struct ActionRow: View {
    let icon: String
    let title: String
    var disabled = false
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            HStack(spacing: 12) {
                Image(systemName: icon)
                    .font(.subheadline.weight(.semibold))
                    .foregroundColor(disabled ? Brand.muted.opacity(0.5) : Brand.linkBlue)
                    .frame(width: 22)
                Text(title)
                    .font(.subheadline.weight(.semibold))
                    .foregroundColor(disabled ? Brand.muted : Brand.navy)
                Spacer(minLength: 8)
                Image(systemName: "chevron.right")
                    .font(.caption2.weight(.bold))
                    .foregroundColor(Brand.muted.opacity(0.5))
            }
            .padding(.vertical, 4)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(disabled)
    }
}

/// One trip: equipment, route, history, and what can be done with it now.
struct TripDetailView: View {
    @EnvironmentObject private var model: AppModel
    @Environment(\.dismiss) private var dismiss
    let tripId: String
    var onChanged: () -> Void = {}

    @State private var detail: TripDetail?
    @State private var loading = true
    @State private var errorMessage: String?
    @State private var sheet: TripSheet?
    @State private var resuming = false
    @State private var confirmingCancel = false
    @State private var confirmingDelete = false
    @State private var confirmingUnswap = false
    @State private var working = false
    /// Kept across retries of the same tap; see RetryKey.
    @State private var stepKeys: [String: RetryKey] = [:]
    @State private var cancelKey = RetryKey()

    private enum TripSheet: String, Identifiable {
        case arrive, destination, seal, update, documents, editNotes, editCustomer

        var id: String { rawValue }
    }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 16) {
                if let errorMessage { ErrorBanner(message: errorMessage) }

                if let detail {
                    summary(detail)
                    actions(detail)
                    contacts(detail)
                    history(detail)
                } else if loading {
                    ProgressView("Loading trip…").frame(maxWidth: .infinity, minHeight: 200)
                }
            }
            .padding(16)
        }
        .screenBackground()
        .navigationTitle(detail?.trip.reference ?? "Trip")
        .navigationBarTitleDisplayMode(.inline)
        .lightBar()
        .refreshable { await load() }
        .task { await load() }
        .sheet(item: $sheet, onDismiss: { changed() }) { sheet in
            Group {
                if let detail {
                    switch sheet {
                    case .arrive:
                        ArriveView(detail: detail) { _ in self.sheet = nil }
                    case .destination:
                        DestinationPickerView(
                            tripId: detail.trip.id,
                            currentId: detail.destination?.id,
                            originId: detail.origin?.id
                        ) {}
                    case .seal:
                        SealSheet(tripId: detail.trip.id, current: detail.trip.sealNumber) {}
                    case .update:
                        SendUpdateSheet(trip: TripUpdateFields(detail))
                    case .documents:
                        DocumentsSheet(scope: .trip(detail.trip.id), containerNumber: detail.container?.number, chassisNumber: detail.chassis?.number)
                    case .editNotes:
                        EditTripNotesSheet(tripId: detail.trip.id, current: detail.trip.driverNotes ?? detail.trip.notes) {}
                    case .editCustomer:
                        EditCustomerSheet(tripId: detail.trip.id, current: detail.trip.customer) {}
                    }
                }
            }
            .sheetChrome()
        }
        .fullScreenCover(isPresented: $resuming) {
            PickupWizardView(mode: .resume(tripId: tripId), model: model) { changed() }
        }
        .confirmPrompt(
            "Cancel this trip?",
            message: "The equipment goes back to where it was picked up.",
            isPresented: $confirmingCancel,
            cancelLabel: "Keep Trip",
            actions: [.destructive("Cancel Trip") { Task { await cancelTrip() } }]
        )
        .confirmPrompt(
            "Delete this trip?",
            message: "This trip will be removed from history. This cannot be undone.",
            isPresented: $confirmingDelete,
            cancelLabel: "Keep Trip",
            actions: [.destructive("Delete Trip") { Task { await deleteTrip() } }]
        )
        .confirmPrompt(
            "Remove the swap tag?",
            message: "This clears the swap pairing on both this trip and the one it was linked to.",
            isPresented: $confirmingUnswap,
            cancelLabel: "Keep as Swap",
            actions: [.destructive("Not a Swap") { Task { await unswapTrip() } }]
        )
    }

    @ViewBuilder
    private func summary(_ detail: TripDetail) -> some View {
        let trip = detail.trip
        let sealEditable = !trip.isBareChassis && trip.isLive && (trip.isLoaded ?? false)
        TripCard(
            content: TripCard.Content(
                status: trip.status,
                isBareChassis: trip.isBareChassis || (detail.container?.number == nil && detail.chassis?.number != nil),
                containerNumber: detail.container?.number,
                chassisNumber: detail.chassis?.number,
                equipmentType: detail.container?.equipmentType,
                containerType: detail.container?.containerType,
                isLoaded: trip.isLoaded ?? false,
                sealNumber: trip.sealNumber,
                originName: detail.origin?.name,
                destinationName: detail.destination?.name,
                isBobtail: trip.isBobtail,
                startedAt: trip.dispatchedAt,
                arrivedAt: trip.arrivedAt
            ),
            onChangeDropoff: trip.isLive && trip.status != "PICKUP_IN_PROGRESS" ? { sheet = .destination } : nil,
            onEditSeal: sealEditable ? { sheet = .seal } : nil
        )

        let notes = trip.driverNotes ?? trip.notes
        if trip.pickedUpAt != nil || trip.dispatchedAt != nil || trip.arrivedAt != nil || trip.droppedOffAt != nil || notes?.isEmpty == false {
            Card {
                InfoRow(label: "Picked up", value: trip.pickedUpAt.map { Format.dateTime($0) })
                InfoRow(label: "Started", value: trip.dispatchedAt.map { Format.dateTime($0) })
                InfoRow(label: "Arrived", value: trip.arrivedAt.map { Format.dateTime($0) })
                InfoRow(label: trip.isBobtail ? "Finished" : "Dropped off", value: trip.droppedOffAt.map { Format.dateTime($0) })
                InfoRow(label: "Notes", value: notes)
            }
        }
    }

    /// The same next step Home offers for this trip, prominent on its own,
    /// then everything else that can be done with it grouped into one card
    /// — the same shape as Contacts and History below — so the screen reads
    /// as a few clear sections instead of a long run of loose buttons.
    @ViewBuilder
    private func actions(_ detail: TripDetail) -> some View {
        let trip = detail.trip
        if trip.isLive {
            if trip.status == "PICKUP_IN_PROGRESS" {
                Button("Continue Pickup") { resuming = true }
                    .buttonStyle(PrimaryButtonStyle())
            } else if detail.destination?.id != nil {
                switch trip.clockStep {
                case .start:
                    Button(working ? "Saving…" : "Start Trip") { Task { await step(.start) } }
                        .buttonStyle(PrimaryButtonStyle())
                        .disabled(working)
                case .arrive:
                    Button(working ? "Saving…" : "Arrive") { Task { await step(.arrive) } }
                        .buttonStyle(PrimaryButtonStyle())
                        .disabled(working)
                case .dropOff:
                    Button(trip.isBobtail ? "Finish Trip" : "Drop Off") { sheet = .arrive }
                        .buttonStyle(PrimaryButtonStyle())
                        .disabled(working)
                }
            } else {
                Button("Set Drop-off") { sheet = .destination }
                    .buttonStyle(PrimaryButtonStyle())
            }
        }

        SectionTitle(text: "Actions")
        Card {
            ActionRow(icon: "doc.text.fill", title: "Documents") { sheet = .documents }
            Divider()
            // Old trips and ones reconstructed from a missing-trip gap are
            // editable too, not just live ones — there is otherwise no way
            // to fix a note after the fact once a trip is finished.
            ActionRow(
                icon: "pencil",
                title: trip.driverNotes?.isEmpty == false || trip.notes?.isEmpty == false ? "Edit Notes" : "Add Notes",
                disabled: trip.status == "CANCELLED"
            ) { sheet = .editNotes }
            Divider()
            // The time card carries this same correction back to the trip
            // if a stop's customer is edited there instead — either side
            // updates the one real value.
            ActionRow(
                icon: "building.2.fill",
                title: trip.customer?.isEmpty == false ? "Edit Customer" : "Add Customer",
                disabled: trip.status == "CANCELLED"
            ) { sheet = .editCustomer }
            Divider()
            ActionRow(
                icon: "paperplane.fill",
                title: "Send Update",
                disabled: TripUpdate.action(for: trip.status) == nil
            ) { sheet = .update }
            // "Swap" is set the moment that button is tapped to start the
            // next pickup — a shortcut to grab the container already
            // sitting there, not necessarily a same-visit hookup the driver
            // meant to call a swap. This is how to take the tag back off,
            // on either half of it.
            if trip.swapPairTripId != nil {
                Divider()
                ActionRow(icon: "arrow.left.arrow.right.circle", title: "Not a Swap", disabled: working) {
                    confirmingUnswap = true
                }
            }
        }

        if trip.isLive {
            Button("Cancel Trip") { confirmingCancel = true }
                .buttonStyle(DangerTextButtonStyle())
                .disabled(working)
        } else {
            Button("Delete Trip") { confirmingDelete = true }
                .buttonStyle(DangerTextButtonStyle())
                .disabled(working)
        }
    }

    @ViewBuilder
    private func contacts(_ detail: TripDetail) -> some View {
        let places = [("Pickup", detail.origin), ("Drop-off", detail.destination)]
            .filter { ($0.1?.mainPhone?.isEmpty == false) || ($0.1?.contactPhone?.isEmpty == false) }
        if !places.isEmpty {
            SectionTitle(text: "Contacts")
            Card {
                ForEach(places, id: \.0) { label, place in
                    PhoneRow(label: "\(label) · \(place?.name ?? "") · Main", number: place?.mainPhone)
                    PhoneRow(label: "\(label) · \(place?.contactName ?? "Contact")", number: place?.contactPhone)
                }
            }
        }
    }

    @ViewBuilder
    private func history(_ detail: TripDetail) -> some View {
        let events = detail.timeline ?? []
        if !events.isEmpty {
            SectionTitle(text: "History")
            Card {
                ForEach(events) { event in
                    TimelineRow(
                        symbol: Words.eventSymbol(event.eventType),
                        title: Words.event(event),
                        lines: Self.lines(for: event),
                        date: event.occurredAt
                    )
                }
            }
        }
    }

    private static func lines(for event: TripEvent) -> [String] {
        var out: [String] = []
        if let place = event.locationName { out.append("At \(place)") }
        if let actor = event.actorName { out.append("By \(actor)") }
        if let chassis = event.chassisNumber { out.append("Chassis \(chassis)") }
        if let notes = event.notes { out.append(notes) }
        return out.filter { !$0.isEmpty }
    }

    private func changed() {
        onChanged()
        Task { await load() }
    }

    private func load() async {
        guard let api = model.api else { return }
        do {
            let loaded: TripDetail = try await api.get("/api/trips/\(tripId)")
            detail = loaded
            errorMessage = nil
        } catch {
            errorMessage = model.handle(error)
        }
        loading = false
    }

    private struct CancelBody: Encodable {
        let eventId: String
    }

    private struct StepBody: Encodable {
        let eventId: String
        let gps: GpsFix?
    }

    /// Start Trip or Arrive: stamp the time now.
    private func step(_ step: TripClockStep) async {
        guard let api = model.api, !working else { return }
        working = true
        defer { working = false }
        do {
            let _: OkResult = try await api.post("/api/trips/\(tripId)/\(step.path)", body: StepBody(
                eventId: stepKeys[step.path, default: RetryKey()].next(),
                gps: await LocationFix.shared.current()
            ))
            stepKeys[step.path, default: RetryKey()].settle()
            changed()
        } catch {
            stepKeys[step.path, default: RetryKey()].settle(error)
            errorMessage = model.handle(error)
        }
    }

    private func cancelTrip() async {
        guard let api = model.api else { return }
        working = true
        defer { working = false }
        do {
            // The id makes a retry on a weak signal count once.
            let _: OkResult = try await api.post("/api/trips/\(tripId)/cancel", body: CancelBody(eventId: cancelKey.next()))
            cancelKey.settle()
            onChanged()
            await load()
        } catch {
            cancelKey.settle(error)
            errorMessage = model.handle(error)
        }
    }

    private func deleteTrip() async {
        guard let api = model.api else { return }
        working = true
        defer { working = false }
        do {
            let _: OkResult = try await api.delete("/api/trips/\(tripId)")
            onChanged()
            dismiss()
        } catch {
            errorMessage = model.handle(error)
        }
    }

    private struct UnswapBody: Encodable {
        let unswap = true
    }

    private func unswapTrip() async {
        guard let api = model.api else { return }
        working = true
        defer { working = false }
        do {
            let _: OkResult = try await api.patch("/api/trips/\(tripId)", body: UnswapBody())
            await load()
            onChanged()
        } catch {
            errorMessage = model.handle(error)
        }
    }
}

/// Drop off at the drop-off (or finish a bobtail). The server decides what
/// that does to the container, chassis and duty cycle; this screen only asks
/// the one question the driver has to answer and sends it.
struct ArriveView: View {
    @EnvironmentObject private var model: AppModel
    @Environment(\.dismiss) private var dismiss
    let detail: TripDetail
    /// Called when the sheet is finished with: true when the arrival was recorded.
    let onDone: (Bool) -> Void

    /// Same field the web app sends: for a container, true leaves the chassis
    /// under the box; for a bare chassis, true keeps it assigned to the driver.
    @State private var retainChassis: Bool?
    /// Stop here but keep everything on the truck; the next leg starts from here.
    @State private var intermediateStop = false
    @State private var notes = ""
    @State private var submitting = false
    @State private var errorMessage: String?
    /// Kept for the life of the screen so a retry is not recorded twice.
    @State private var eventId = UUID().uuidString.lowercased()

    private var hasChassis: Bool { detail.trip.chassisId != nil }
    private var isBare: Bool { detail.trip.isBareChassis }
    private var canArrive: Bool {
        detail.destination?.id != nil && !submitting && (isBobtail || selected != nil)
    }

    private var isBobtail: Bool { detail.trip.isBobtail }

    private var placeSentence: String {
        if intermediateStop { return "This leg ends and the next one starts from here." }
        if isBobtail { return "The bobtail ends here." }
        if isBare { return "This trip ends here." }
        if detail.trip.swapPairTripId != nil && !(detail.trip.isLoaded ?? false) {
            return "This finishes the empty at the customer. The load stays on Home."
        }
        switch detail.destination?.type {
        case "CUSTOMER": return "The container stays at the customer to load. This trip ends."
        case "COMPANY_YARD": return "The container stays in the yard. This trip ends."
        case "MARINE_TERMINAL", "RAIL_TERMINAL": return "The container is returned. This trip ends."
        default: return "This trip ends here."
        }
    }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 16) {
                    if let errorMessage { ErrorBanner(message: errorMessage) }

                    place

                    if !isBobtail {
                        SectionTitle(text: "What happens here?")
                        VStack(spacing: 0) {
                            ForEach(Array(options.enumerated()), id: \.element) { index, option in
                                if index > 0 { Divider().padding(.leading, 88) }
                                optionRow(option)
                            }
                        }
                        .cardSurface()
                    }

                    SectionTitle(text: "Notes (optional)")
                    TextField("Anything dispatch should know", text: $notes, axis: .vertical)
                        .lineLimit(2...5)
                        .padding(12)
                        .background(Brand.paper)
                        .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
                        .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).stroke(Brand.line))

                    Button(submitting ? "Recording…" : (isBobtail ? "Finish Trip" : (intermediateStop ? "Start Next Leg" : "Drop Off"))) { Task { await arrive() } }
                        .buttonStyle(PrimaryButtonStyle())
                        .disabled(!canArrive)
                }
                .padding(16)
            }
            .screenBackground()
            .navigationTitle(isBobtail ? "Finish Trip" : "Drop Off")
            .navigationBarTitleDisplayMode(.inline)
            .lightBar()
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Close") { dismiss() }
                }
            }
        }
    }

    /// The three things a driver can do at a stop, as the terminal apps show
    /// them: one row each, with a drawing of what stays behind.
    private enum Option: Hashable {
        case dropContainer, dropBoth, parkChassis, keepChassis, intermediate
    }

    private var options: [Option] {
        if isBare { return [.parkChassis, .keepChassis, .intermediate] }
        if !hasChassis { return [.dropContainer, .intermediate] }
        return [.dropContainer, .dropBoth, .intermediate]
    }

    private var selected: Option? {
        if intermediateStop { return .intermediate }
        if !hasChassis { return retainChassis == nil ? nil : .dropContainer }
        switch retainChassis {
        case true?: return isBare ? .keepChassis : .dropBoth
        case false?: return isBare ? .parkChassis : .dropContainer
        case nil: return nil
        }
    }

    private func pick(_ option: Option) {
        intermediateStop = option == .intermediate
        switch option {
        case .dropBoth, .keepChassis: retainChassis = true
        case .dropContainer, .parkChassis: retainChassis = false
        case .intermediate: retainChassis = nil
        }
    }

    private func optionRow(_ option: Option) -> some View {
        let isOn = selected == option
        let (title, line, glyph): (String, String, RigGlyph) = {
            switch option {
            case .dropContainer:
                return ("Drop Container", hasChassis ? "You keep the chassis" : "The container stays here", RigGlyph(container: true))
            case .dropBoth:
                return ("Drop Container & Chassis", "Both stay here", RigGlyph(container: true, chassis: true))
            case .parkChassis:
                return ("Park Chassis Here", "The chassis stays here", RigGlyph(chassis: true))
            case .keepChassis:
                return ("Keep Chassis", "It stays on your truck", RigGlyph(chassis: true, tractor: true))
            case .intermediate:
                return ("Intermediate Stop", "Everything stays on, next leg starts here", RigGlyph(container: !isBare, chassis: hasChassis, tractor: true))
            }
        }()
        return Button { pick(option) } label: {
            HStack(spacing: 12) {
                glyph
                VStack(alignment: .leading, spacing: 2) {
                    Text(title)
                        .font(.body.weight(.semibold))
                        .foregroundColor(Brand.navy)
                    Text(line)
                        .font(.footnote)
                        .foregroundColor(Brand.muted)
                }
                Spacer(minLength: 8)
                Image(systemName: isOn ? "checkmark.circle.fill" : "circle")
                    .font(.title3)
                    .foregroundColor(isOn ? Brand.linkBlue : Brand.line)
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 14)
            .background(isOn ? Brand.linkBlue.opacity(0.06) : Color.clear)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(isOn ? .isSelected : [])
    }

    /// Where, and what's on the truck, in two lines.
    private var place: some View {
        Card {
            HStack(alignment: .firstTextBaseline) {
                Text(detail.destination?.name ?? "No drop-off set")
                    .font(.title3.weight(.bold))
                    .foregroundColor(Brand.navy)
                Spacer(minLength: 8)
                Text(Words.locationType(detail.destination?.type))
                    .font(.footnote)
                    .foregroundColor(Brand.muted)
            }
            let equipment = [detail.container?.number, detail.chassis?.number].compactMap { $0 }
            if !equipment.isEmpty {
                Text(equipment.joined(separator: " · "))
                    .font(.subheadline.weight(.semibold).monospacedDigit())
                    .foregroundColor(Brand.muted)
            }
            if selected != nil || isBobtail {
                Text(placeSentence)
                    .font(.footnote)
                    .foregroundColor(Brand.navy)
            }
        }
    }

    private struct ArriveBody: Encodable {
        let eventId: String
        let destinationLocationId: String
        let retainChassis: Bool
        let intermediateStop: Bool
        let notes: String?
        let gps: GpsFix?
    }

    private func arrive() async {
        guard let api = model.api, let destinationId = detail.destination?.id else { return }
        submitting = true
        errorMessage = nil
        defer { submitting = false }
        let trimmed = notes.trimmingCharacters(in: .whitespacesAndNewlines)
        do {
            let _: OkResult = try await api.post(
                "/api/trips/\(detail.trip.id)/dropoff",
                body: ArriveBody(
                    eventId: eventId,
                    destinationLocationId: destinationId,
                    retainChassis: intermediateStop || retainChassis == true,
                    intermediateStop: intermediateStop,
                    notes: trimmed.isEmpty ? nil : trimmed,
                    gps: await LocationFix.shared.current()
                )
            )
            onDone(true)
        } catch {
            errorMessage = model.handle(error)
        }
    }
}

/// Arrive for a trip Home knows only by its id: fetch it, then ask.
struct ArriveSheet: View {
    @EnvironmentObject private var model: AppModel
    let tripId: String
    /// Called when the sheet is finished with: true when the arrival was recorded.
    let onDone: (Bool) -> Void

    @State private var detail: TripDetail?
    @State private var errorMessage: String?

    var body: some View {
        Group {
            if let detail {
                ArriveView(detail: detail, onDone: onDone)
            } else if let errorMessage {
                VStack(spacing: 16) {
                    ErrorBanner(message: errorMessage)
                    Button("Close") { onDone(false) }.buttonStyle(SecondaryButtonStyle())
                }
                .padding(16)
            } else {
                ProgressView("Loading trip…")
            }
        }
        .task {
            guard let api = model.api else { return }
            do {
                let loaded: TripDetail = try await api.get("/api/trips/\(tripId)")
                detail = loaded
            } catch {
                errorMessage = model.handle(error)
            }
        }
    }
}

/// A month at a time, with a dot on every day that has something (a trip, a
/// task). Tapping a day filters the list below, as the web app's calendar
/// does. Shared by Trips and Tasks — nothing here is trip-specific.
struct DayPickerCalendar: View {
    let days: Set<Date>
    @Binding var selected: Date?

    @State private var month: Date = Calendar.current.startOfDay(for: Date())

    private var calendar: Calendar { Calendar.current }

    private var title: String {
        let formatter = DateFormatter()
        formatter.dateFormat = "LLLL yyyy"
        return formatter.string(from: month)
    }

    /// Leading blanks so the first of the month lands under its weekday.
    private var cells: [Date?] {
        guard let first = calendar.date(from: calendar.dateComponents([.year, .month], from: month)),
              let range = calendar.range(of: .day, in: .month, for: first) else { return [] }
        let blanks = calendar.component(.weekday, from: first) - calendar.firstWeekday
        let leading = Array(repeating: Date?.none, count: (blanks + 7) % 7)
        return leading + range.compactMap { day in calendar.date(byAdding: .day, value: day - 1, to: first) }
    }

    private var weekdayNames: [String] {
        let symbols = calendar.veryShortStandaloneWeekdaySymbols
        let start = calendar.firstWeekday - 1
        return Array(symbols[start...] + symbols[..<start])
    }

    var body: some View {
        VStack(spacing: 10) {
            HStack {
                Button {
                    step(-1)
                } label: {
                    Image(systemName: "chevron.left")
                }
                .frame(minWidth: 44, minHeight: 36)
                .accessibilityLabel("Previous month")
                Spacer()
                Text(title)
                    .font(.headline)
                    .foregroundColor(Brand.navy)
                Spacer()
                Button {
                    step(1)
                } label: {
                    Image(systemName: "chevron.right")
                }
                .frame(minWidth: 44, minHeight: 36)
                .accessibilityLabel("Next month")
            }
            .buttonStyle(.plain)
            .foregroundColor(Brand.linkBlue)

            HStack(spacing: 0) {
                ForEach(Array(weekdayNames.enumerated()), id: \.offset) { _, name in
                    Text(name)
                        .font(.caption2.weight(.bold))
                        .foregroundColor(Brand.muted)
                        .frame(maxWidth: .infinity)
                }
            }

            LazyVGrid(columns: Array(repeating: GridItem(.flexible(), spacing: 2), count: 7), spacing: 4) {
                ForEach(Array(cells.enumerated()), id: \.offset) { _, day in
                    if let day {
                        dayCell(day)
                    } else {
                        Color.clear.frame(height: 42)
                    }
                }
            }
        }
        .padding(14)
        .cardSurface()
    }

    private func dayCell(_ day: Date) -> some View {
        let hasEntries = days.contains { calendar.isDate($0, inSameDayAs: day) }
        let isSelected = selected.map { calendar.isDate($0, inSameDayAs: day) } ?? false
        let isToday = calendar.isDateInToday(day)
        return Button {
            selected = isSelected ? nil : day
        } label: {
            VStack(spacing: 3) {
                Text("\(calendar.component(.day, from: day))")
                    .font(.subheadline.weight(isToday ? .bold : .semibold))
                    .foregroundColor(isSelected ? .white : (hasEntries ? Brand.navy : Brand.muted.opacity(0.7)))
                Circle()
                    .fill(hasEntries ? (isSelected ? Color.white : Brand.linkBlue) : .clear)
                    .frame(width: 5, height: 5)
            }
            .frame(maxWidth: .infinity)
            .frame(height: 42)
            .background(isSelected ? Brand.navy : (isToday ? Brand.skyWash : .clear))
            .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
        }
        .buttonStyle(.plain)
        .disabled(!hasEntries)
        .accessibilityLabel(Format.day(day))
        .accessibilityHint(hasEntries ? "Has entries" : "Nothing this day")
        .accessibilityAddTraits(isSelected ? [.isButton, .isSelected] : .isButton)
    }

    private func step(_ months: Int) {
        if let next = calendar.date(byAdding: .month, value: months, to: month) { month = next }
    }
}

/// A customer swap opened as one: the empty left behind and the load taken,
/// with one update to dispatch that reads as a swap. Each half still opens
/// on its own for anything that only applies to that trip.
private struct SwapDetailView: View {
    @EnvironmentObject private var model: AppModel
    let pair: SwapPair
    var onChanged: () -> Void = {}

    @State private var dropped: TripDetail?
    @State private var picked: TripDetail?
    @State private var loading = true
    @State private var errorMessage: String?
    @State private var sheet: SwapSheet?
    @State private var confirmingUnswap = false
    @State private var working = false
    @Environment(\.dismiss) private var dismiss

    private enum SwapSheet: String, Identifiable {
        case update, droppedDocuments, pickedDocuments

        var id: String { rawValue }
    }

    private var place: String { pair.load.originName ?? pair.empty.destinationName ?? "Customer" }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 16) {
                if let errorMessage { ErrorBanner(message: errorMessage) }

                if let dropped, let picked {
                    Label("Swap at \(place)", systemImage: "arrow.left.arrow.right")
                        .font(.title3.weight(.bold))
                        .foregroundColor(Brand.navy)

                    SectionTitle(text: "Dropped")
                    half(dropped)
                    SectionTitle(text: "Picked up")
                    half(picked)
                    actions(dropped: dropped, picked: picked)
                    history(dropped: dropped, picked: picked)
                } else if loading {
                    ProgressView("Loading swap…").frame(maxWidth: .infinity, minHeight: 200)
                }
            }
            .padding(16)
        }
        .screenBackground()
        .navigationTitle("Swap")
        .navigationBarTitleDisplayMode(.inline)
        .lightBar()
        .refreshable { await load() }
        .task { await load() }
        .sheet(item: $sheet) { sheet in
            Group {
                if let dropped, let picked {
                    switch sheet {
                    case .update:
                        SendUpdateSheet(trip: TripUpdateFields(picked), swapDropped: TripUpdateFields(dropped))
                    case .droppedDocuments:
                        DocumentsSheet(scope: .trip(dropped.trip.id), containerNumber: dropped.container?.number, chassisNumber: dropped.chassis?.number)
                    case .pickedDocuments:
                        DocumentsSheet(scope: .trip(picked.trip.id), containerNumber: picked.container?.number, chassisNumber: picked.chassis?.number)
                    }
                }
            }
            .sheetChrome()
        }
        .confirmPrompt(
            "Remove the swap tag?",
            message: "This clears the swap pairing on both trips. They stay in your history as separate trips.",
            isPresented: $confirmingUnswap,
            cancelLabel: "Keep as Swap",
            actions: [.destructive("Not a Swap") { Task { await unswap() } }]
        )
    }

    private func half(_ detail: TripDetail) -> some View {
        let trip = detail.trip
        return TripCard(
            content: TripCard.Content(
                status: trip.status,
                isBareChassis: false,
                containerNumber: detail.container?.number,
                chassisNumber: detail.chassis?.number,
                equipmentType: detail.container?.equipmentType,
                containerType: detail.container?.containerType,
                isLoaded: trip.isLoaded ?? false,
                sealNumber: trip.sealNumber,
                originName: detail.origin?.name,
                destinationName: detail.destination?.name,
                isBobtail: false,
                startedAt: trip.dispatchedAt,
                arrivedAt: trip.arrivedAt
            ),
            onChangeDropoff: nil,
            onEditSeal: nil
        )
    }

    @ViewBuilder
    private func actions(dropped: TripDetail, picked: TripDetail) -> some View {
        SectionTitle(text: "Actions")
        Card {
            ActionRow(icon: "paperplane.fill", title: "Send Swap Update") { sheet = .update }
            Divider()
            ActionRow(icon: "doc.text.fill", title: "Documents · Dropped") { sheet = .droppedDocuments }
            Divider()
            ActionRow(icon: "doc.text.fill", title: "Documents · Picked up") { sheet = .pickedDocuments }
            Divider()
            NavigationLink(value: pair.empty) {
                rowLabel(icon: "arrow.down.circle", title: "Open the Dropped Trip")
            }
            .buttonStyle(.plain)
            Divider()
            NavigationLink(value: pair.load) {
                rowLabel(icon: "arrow.up.circle", title: "Open the Picked-up Trip")
            }
            .buttonStyle(.plain)
            Divider()
            ActionRow(icon: "arrow.left.arrow.right.circle", title: "Not a Swap", disabled: working) {
                confirmingUnswap = true
            }
        }
    }

    private func rowLabel(icon: String, title: String) -> some View {
        HStack(spacing: 12) {
            Image(systemName: icon)
                .font(.subheadline.weight(.semibold))
                .foregroundColor(Brand.linkBlue)
                .frame(width: 22)
            Text(title)
                .font(.subheadline.weight(.semibold))
                .foregroundColor(Brand.navy)
            Spacer(minLength: 8)
            Image(systemName: "chevron.right")
                .font(.caption2.weight(.bold))
                .foregroundColor(Brand.muted.opacity(0.5))
        }
        .padding(.vertical, 4)
        .contentShape(Rectangle())
    }

    @ViewBuilder
    private func history(dropped: TripDetail, picked: TripDetail) -> some View {
        let events = ((dropped.timeline ?? []) + (picked.timeline ?? [])).sorted { ($0.occurredAt ?? .distantPast) < ($1.occurredAt ?? .distantPast) }
        if !events.isEmpty {
            SectionTitle(text: "History")
            Card {
                ForEach(events) { event in
                    TimelineRow(
                        symbol: Words.eventSymbol(event.eventType),
                        title: Words.event(event),
                        lines: Self.lines(for: event),
                        date: event.occurredAt
                    )
                }
            }
        }
    }

    private static func lines(for event: TripEvent) -> [String] {
        var out: [String] = []
        if let place = event.locationName { out.append("At \(place)") }
        if let actor = event.actorName { out.append("By \(actor)") }
        if let chassis = event.chassisNumber { out.append("Chassis \(chassis)") }
        if let notes = event.notes { out.append(notes) }
        return out.filter { !$0.isEmpty }
    }

    private func load() async {
        guard let api = model.api else { return }
        do {
            async let first: TripDetail = api.get("/api/trips/\(pair.empty.id)")
            async let second: TripDetail = api.get("/api/trips/\(pair.load.id)")
            let (empty, load) = try await (first, second)
            dropped = empty
            picked = load
            errorMessage = nil
        } catch {
            errorMessage = model.handle(error)
        }
        loading = false
    }

    private struct UnswapBody: Encodable {
        let unswap = true
    }

    /// Either half clears both: the server unpairs the two trips together.
    private func unswap() async {
        guard let api = model.api else { return }
        working = true
        defer { working = false }
        do {
            let _: OkResult = try await api.patch("/api/trips/\(pair.load.id)", body: UnswapBody())
            onChanged()
            dismiss()
        } catch {
            errorMessage = model.handle(error)
        }
    }
}
