import SwiftUI

/// Record a trip the driver ran without the app, one question to a screen
/// like New Pickup. Container and bare-chassis trips and bobtails go to
/// POST /api/trips/manual, which writes the finished trip (and the pool and
/// chassis state a live run would leave); a swap records the empty in and the
/// load out together through POST /api/trips/manual-swap.
struct ManualTripEntrySheet: View {
    @EnvironmentObject private var model: AppModel
    @Environment(\.dismiss) private var dismiss

    /// When opened from a trip-history gap, the gap this trip should close.
    var gap: TripGap?
    /// CONTAINER, or BOBTAIL when the driver said the gap was a bobtail.
    var startKind = "CONTAINER"
    let onSaved: (String) -> Void

    private enum Step: Hashable {
        case kind
        case emptyBox, emptyLine, emptySize, emptyChassis, swapStop
        case box, line, size, load, seal, chassis
        case origin, destination, times, details, review
    }

    @State private var step: Step = .kind
    @State private var kind = "CONTAINER"
    @State private var containerNumber = ""
    @State private var containerType: String?
    @State private var equipmentType: String?
    @State private var chassisNumber = ""
    @State private var isLoaded: Bool?
    @State private var sealNumber = ""
    @State private var originId: String?
    @State private var originName: String?
    @State private var destinationId: String?
    @State private var destinationName: String?
    @State private var customer = ""
    @State private var pickedUpAt = Date()
    @State private var droppedOffAt = Date()
    @State private var notes = ""
    /// Swap only: the empty dropped, and the stop and time of the swap. The
    /// load fields above describe what was picked up there.
    @State private var emptyNumber = ""
    @State private var emptyType: String?
    @State private var emptySize: String?
    @State private var emptyChassis = ""
    @State private var swapId: String?
    @State private var swapName: String?
    @State private var swappedAt = Date()
    @State private var locations: [LocationListItem] = []
    @State private var locationsLoading = true
    @State private var locationSearch = ""
    @State private var here: GpsFix?
    @State private var started = false
    @State private var saving = false
    @State private var errorMessage: String?

    private var isBareChassis: Bool { kind == "BARE_CHASSIS" }
    private var isSwap: Bool { kind == "SWAP" }
    private var isBobtail: Bool { kind == "BOBTAIL" }

    /// The questions this kind of trip asks, in order.
    private var steps: [Step] {
        switch kind {
        case "BARE_CHASSIS": return [.kind, .chassis, .origin, .destination, .times, .details, .review]
        case "BOBTAIL": return [.kind, .origin, .destination, .times, .details, .review]
        case "SWAP":
            return [.kind, .origin, .emptyBox, .emptyLine, .emptySize, .emptyChassis, .swapStop,
                    .box, .line, .size, .seal, .chassis, .destination, .times, .details, .review]
        default:
            var list: [Step] = [.kind, .box, .line, .size, .load]
            if isLoaded == true { list.append(.seal) }
            return list + [.chassis, .origin, .destination, .times, .details, .review]
        }
    }

    private var stepIndex: Int { steps.firstIndex(of: step) ?? 0 }
    private var progress: Double { Double(stepIndex + 1) / Double(steps.count) }

    private static func chassisOk(_ number: String) -> Bool { number.isEmpty || Marking.isCompleteChassis(number) }

    private var timesInOrder: Bool {
        isSwap ? pickedUpAt <= swappedAt && swappedAt <= droppedOffAt : droppedOffAt >= pickedUpAt
    }

    private var title: String {
        switch step {
        case .kind: return "Record a Trip"
        case .emptyBox, .emptyLine, .emptySize, .emptyChassis: return "Empty Dropped"
        case .swapStop: return "Swap"
        case .box, .line, .size, .load, .seal:
            return isSwap ? "Load Picked Up" : "Container"
        case .chassis: return "Chassis"
        case .origin: return isSwap ? "Empty From" : "Started At"
        case .destination: return isSwap ? "Load To" : "Ended At"
        case .times: return "Times"
        case .details: return "Details"
        case .review: return "Review"
        }
    }

    /// Steps that take typing keep a Continue button; the rest move on when
    /// an answer is tapped.
    private var showsContinue: Bool {
        [.box, .emptyBox, .seal, .chassis, .emptyChassis, .times, .details].contains(step)
    }

    private var canContinue: Bool {
        switch step {
        case .box:
            let normalized = Marking.normalize(containerNumber)
            return Marking.checkContainer(containerNumber).structureValid
                && !(isSwap && normalized == Marking.normalize(emptyNumber))
        case .emptyBox: return Marking.checkContainer(emptyNumber).structureValid
        case .seal: return !sealNumber.trimmingCharacters(in: .whitespaces).isEmpty
        case .chassis: return isBareChassis ? Marking.isCompleteChassis(chassisNumber) : Self.chassisOk(chassisNumber)
        case .emptyChassis: return Self.chassisOk(emptyChassis)
        case .times: return timesInOrder
        default: return true
        }
    }

    var body: some View {
        NavigationStack {
            VStack(spacing: 0) {
                ProgressView(value: progress)
                    .tint(Brand.linkBlue)
                    .accessibilityLabel("Step \(stepIndex + 1) of \(steps.count)")

                ScrollView {
                    VStack(alignment: .leading, spacing: 14) {
                        if let errorMessage { ErrorBanner(message: errorMessage) }
                        if let gap, stepIndex <= 1 {
                            Banner(kind: .info, message: "Fills the gap between \(gap.fromName) and \(gap.toName).")
                        }
                        stepContent
                    }
                    .padding(16)
                    .animation(.easeInOut(duration: 0.2), value: step)
                }
                .scrollDismissesKeyboard(.interactively)
            }
            .screenBackground()
            .navigationTitle(title)
            .navigationBarTitleDisplayMode(.inline)
            .lightBar()
            .toolbar {
                ToolbarItem(placement: .navigationBarLeading) {
                    if stepIndex > 0 {
                        Button { back() } label: { Label("Back", systemImage: "chevron.left") }
                    } else {
                        Button("Close") { dismiss() }
                    }
                }
            }
            .safeAreaInset(edge: .bottom) { bottomBar }
            .task { await begin() }
        }
    }

    // MARK: Steps

    @ViewBuilder
    private var stepContent: some View {
        switch step {
        case .kind: kindStep
        case .emptyBox:
            StepPrompt(text: "Which empty did you drop?")
            numberField($emptyNumber)
        case .emptyLine: lineStep($emptyType)
        case .emptySize: sizeStep($emptySize)
        case .emptyChassis:
            StepPrompt(text: "Was the empty on a chassis?")
            chassisField($emptyChassis, optional: true)
        case .swapStop:
            StepPrompt(text: "Where was the swap?")
            locationList(selected: swapId, excluding: originId) { location in
                swapId = location.id
                swapName = location.name
            }
        case .box:
            StepPrompt(text: isSwap ? "Which load did you pick up?" : "Which container?")
            numberField($containerNumber)
            if isSwap, !containerNumber.isEmpty, Marking.normalize(containerNumber) == Marking.normalize(emptyNumber) {
                Text("That is the empty you dropped.").font(.footnote).foregroundColor(Brand.danger)
            }
        case .line: lineStep($containerType)
        case .size: sizeStep($equipmentType)
        case .load:
            StepPrompt(text: "Empty or loaded?")
            OptionRow(symbol: "shippingbox", title: "Empty", selected: isLoaded == false) { isLoaded = false; advance() }
            OptionRow(symbol: "shippingbox.fill", title: "Loaded", selected: isLoaded == true) { isLoaded = true; advance() }
        case .seal:
            StepPrompt(text: "What is the seal number?")
            FieldBox {
                TextField("Seal number", text: $sealNumber)
                    .font(.system(.title3, design: .monospaced).weight(.semibold))
                    .textInputAutocapitalization(.characters)
                    .autocorrectionDisabled()
            }
        case .chassis:
            StepPrompt(text: isBareChassis ? "Which chassis?" : "Was it on a chassis?")
            chassisField($chassisNumber, optional: !isBareChassis)
        case .origin:
            StepPrompt(text: originPrompt)
            locationList(selected: originId, excluding: nil) { location in
                originId = location.id
                originName = location.name
            }
        case .destination:
            StepPrompt(text: destinationPrompt)
            locationList(selected: destinationId, excluding: isSwap ? swapId : originId) { location in
                destinationId = location.id
                destinationName = location.name
            }
        case .times: timesStep
        case .details: detailsStep
        case .review: reviewStep
        }
    }

    private var originPrompt: String {
        switch kind {
        case "SWAP": return "Where did you get the empty?"
        case "BOBTAIL": return "Where did you leave from?"
        default: return "Where did you pick it up?"
        }
    }

    private var destinationPrompt: String {
        switch kind {
        case "SWAP": return "Where did the load go?"
        case "BOBTAIL": return "Where did you drive to?"
        default: return "Where did you drop it off?"
        }
    }

    @ViewBuilder
    private var kindStep: some View {
        StepPrompt(text: "What did you move?")
        OptionRow(symbol: "shippingbox.fill", title: "Container", detail: "A box, on a chassis or not", selected: kind == "CONTAINER") { choose(kind: "CONTAINER") }
        OptionRow(symbol: "box.truck.fill", title: "Bare chassis", detail: "A chassis with nothing on it", selected: kind == "BARE_CHASSIS") { choose(kind: "BARE_CHASSIS") }
        OptionRow(symbol: "arrow.left.arrow.right", title: "Swap", detail: "Dropped an empty and took a load", selected: kind == "SWAP") { choose(kind: "SWAP") }
        OptionRow(symbol: "box.truck", title: "Bobtail", detail: "The tractor alone", selected: kind == "BOBTAIL") { choose(kind: "BOBTAIL") }
    }

    @ViewBuilder
    private func numberField(_ number: Binding<String>) -> some View {
        let check = Marking.checkContainer(number.wrappedValue)
        MarkingField(
            placeholder: "MSCU4521894",
            text: Binding(get: { number.wrappedValue }, set: { number.wrappedValue = Marking.maskContainer($0) }),
            state: number.wrappedValue.count >= 11 ? (check.valid ? .ok : .problem) : .idle
        )
        if number.wrappedValue.count >= 11 {
            if let problem = check.problem {
                Text(problem).font(.footnote).foregroundColor(Brand.danger)
            }
            if let note = check.note {
                Text(note).font(.footnote).foregroundColor(Brand.warn)
            }
        } else {
            Text("Four letters and seven digits, as painted on the box.")
                .font(.footnote)
                .foregroundColor(Brand.muted)
        }
    }

    @ViewBuilder
    private func lineStep(_ line: Binding<String?>) -> some View {
        StepPrompt(text: "Whose container is it?")
        ForEach(EquipmentChoices.lines, id: \.value) { choice in
            OptionRow(symbol: "shippingbox.fill", title: choice.label, selected: line.wrappedValue == choice.value) {
                line.wrappedValue = choice.value
                advance()
            }
        }
    }

    @ViewBuilder
    private func sizeStep(_ size: Binding<String?>) -> some View {
        StepPrompt(text: "How long is it?")
        ForEach(EquipmentChoices.sizes, id: \.value) { choice in
            OptionRow(symbol: "ruler.fill", title: choice.label, selected: size.wrappedValue == choice.value) {
                size.wrappedValue = choice.value
                advance()
            }
        }
    }

    @ViewBuilder
    private func chassisField(_ number: Binding<String>, optional: Bool) -> some View {
        let ok = Self.chassisOk(number.wrappedValue)
        MarkingField(
            placeholder: "AIMZ481345",
            text: Binding(get: { number.wrappedValue }, set: { number.wrappedValue = Marking.maskChassis($0) }),
            state: number.wrappedValue.isEmpty ? .idle : (ok ? .ok : .problem)
        )
        Text(ok ? (optional ? "Leave it blank if there was no chassis." : "Four letters then six digits.") : "A chassis number is four letters then six digits.")
            .font(.footnote)
            .foregroundColor(ok ? Brand.muted : Brand.danger)
    }

    @ViewBuilder
    private func locationList(selected: String?, excluding: String?, choose: @escaping (LocationListItem) -> Void) -> some View {
        SearchField(prompt: "Search locations", text: $locationSearch)
        let choices = filteredLocations(excluding: excluding)
        let options = choices.items
        if locationsLoading {
            ProgressView().frame(maxWidth: .infinity, minHeight: 100)
        } else if options.isEmpty {
            EmptyNote(
                title: locationSearch.isEmpty ? "No locations yet" : "No locations match",
                detail: "Pick a yard, terminal or customer. Your dispatcher adds new locations."
            )
        } else {
            ForEach(options) { location in
                OptionRow(
                    symbol: Words.locationSymbol(location.type),
                    title: location.name,
                    detail: location.addressLine,
                    selected: selected == location.id,
                    highlight: NearestLocation.badge(for: location, nearest: choices.nearest)
                ) {
                    choose(location)
                    advance()
                }
            }
        }
    }

    private var isSearching: Bool { !locationSearch.trimmingCharacters(in: .whitespaces).isEmpty }

    private func filteredLocations(excluding: String?) -> (items: [LocationListItem], nearest: NearestLocation?) {
        let needle = locationSearch.trimmingCharacters(in: .whitespaces).lowercased()
        let matches = locations.filter { location in
            guard location.id != excluding else { return false }
            guard !needle.isEmpty else { return true }
            return location.name.lowercased().contains(needle)
                || (location.addressLine1 ?? "").lowercased().contains(needle)
                || (location.city ?? "").lowercased().contains(needle)
        }
        return NearestLocation.lifted(matches, near: here, searching: isSearching)
    }

    @ViewBuilder
    private var timesStep: some View {
        StepPrompt(text: "When did it happen?")
        switch kind {
        case "SWAP":
            timeField("Left with the empty", $pickedUpAt)
            timeField("Swapped", $swappedAt)
            timeField("Dropped the load", $droppedOffAt)
        case "BOBTAIL":
            timeField("Left", $pickedUpAt)
            timeField("Arrived", $droppedOffAt)
        default:
            timeField("Picked up", $pickedUpAt)
            timeField("Dropped off", $droppedOffAt)
        }
        if !timesInOrder {
            Text(isSwap ? "Times should run: left with the empty, swap, load dropped." : "The end should be after the start.")
                .font(.footnote)
                .foregroundColor(Brand.danger)
        }
    }

    private func timeField(_ title: String, _ date: Binding<Date>) -> some View {
        HStack {
            Text(title)
                .font(.body.weight(.semibold))
                .foregroundColor(Brand.navy)
            Spacer(minLength: 8)
            DatePicker(title, selection: date, displayedComponents: [.date, .hourAndMinute])
                .labelsHidden()
        }
        .padding(.horizontal, 14)
        .frame(minHeight: 58)
        .cardSurface()
    }

    @ViewBuilder
    private var detailsStep: some View {
        StepPrompt(text: "Anything else?")
        if !isBobtail {
            FieldLabel(text: "Customer (optional)")
            FieldBox { TextField("Customer", text: $customer) }
        }
        FieldLabel(text: "Notes (optional)")
        FieldBox {
            TextField("What happened", text: $notes, axis: .vertical)
                .lineLimit(3...6)
        }
    }

    @ViewBuilder
    private var reviewStep: some View {
        StepPrompt(text: "Check it, then save.")
        if isSwap {
            SectionTitle(text: "Empty in")
            TripCard(content: TripCard.Content(
                containerNumber: emptyNumber,
                chassisNumber: emptyChassis.isEmpty ? nil : emptyChassis,
                equipmentType: emptySize,
                containerType: emptyType,
                originName: originName,
                destinationName: swapName
            ))
            SectionTitle(text: "Load out")
            TripCard(content: TripCard.Content(
                containerNumber: containerNumber,
                chassisNumber: chassisNumber.isEmpty ? nil : chassisNumber,
                equipmentType: equipmentType,
                containerType: containerType,
                isLoaded: true,
                sealNumber: sealNumber,
                originName: swapName,
                destinationName: destinationName
            ))
        } else {
            TripCard(content: TripCard.Content(
                isBareChassis: isBareChassis,
                containerNumber: kind == "CONTAINER" ? containerNumber : nil,
                chassisNumber: isBobtail || chassisNumber.isEmpty ? nil : chassisNumber,
                equipmentType: kind == "CONTAINER" ? equipmentType : nil,
                containerType: kind == "CONTAINER" ? containerType : nil,
                isLoaded: kind == "CONTAINER" && isLoaded == true,
                sealNumber: isLoaded == true ? sealNumber : nil,
                originName: originName,
                destinationName: destinationName,
                isBobtail: isBobtail
            ))
        }
        Card {
            reviewTime(isSwap ? "Left with the empty" : isBobtail ? "Left" : "Picked up", pickedUpAt)
            if isSwap { reviewTime("Swapped", swappedAt) }
            reviewTime(isSwap ? "Dropped the load" : isBobtail ? "Arrived" : "Dropped off", droppedOffAt)
        }
    }

    private func reviewTime(_ label: String, _ date: Date) -> some View {
        HStack {
            Text(label).font(.subheadline).foregroundColor(Brand.muted)
            Spacer()
            Text(Format.dateTime(date)).font(.subheadline.weight(.semibold)).foregroundColor(Brand.navy)
        }
    }

    @ViewBuilder
    private var bottomBar: some View {
        if step == .review {
            BottomBar {
                Button(saving ? "Saving…" : (isSwap ? "Save Swap" : isBobtail ? "Save Bobtail" : "Save Trip")) {
                    Task { await save() }
                }
                .buttonStyle(PrimaryButtonStyle())
                .disabled(saving)
            }
        } else if showsContinue {
            BottomBar {
                Button("Continue") { advance() }
                    .buttonStyle(PrimaryButtonStyle())
                    .disabled(!canContinue)
            }
        }
    }

    // MARK: Moving through

    private func choose(kind newKind: String) {
        kind = newKind
        advance()
    }

    private func advance() {
        errorMessage = nil
        locationSearch = ""
        let list = steps
        guard let index = list.firstIndex(of: step), index + 1 < list.count else { return }
        step = list[index + 1]
    }

    private func back() {
        errorMessage = nil
        locationSearch = ""
        let list = steps
        guard let index = list.firstIndex(of: step), index > 0 else { return }
        step = list[index - 1]
    }

    /// Loads the locations once; from a gap, fills in the two stops (and for
    /// a bobtail the time between the trips) and starts past what is known.
    private func begin() async {
        guard !started else { return }
        started = true
        kind = startKind
        if let gap {
            if let id = gap.fromLocationId { originId = id; originName = gap.fromName }
            if let id = gap.toLocationId { destinationId = id; destinationName = gap.toName }
            if isBobtail, let endedAt = gap.endedAt, let resumedAt = gap.resumedAt, endedAt <= resumedAt {
                pickedUpAt = endedAt
                droppedOffAt = resumedAt
            }
            if isBobtail && originId != nil && destinationId != nil {
                step = .times
            } else if let first = steps.dropFirst().first {
                step = first
            }
        }
        guard let api = model.api else { return }
        async let position = LocationFix.shared.lastKnown()
        do {
            let list: LocationList = try await api.get("/api/locations", query: ["limit": "200", "lite": "1"])
            here = await position
            locations = list.items.filter { !($0.isUncategorized ?? false) }
        } catch {
            errorMessage = model.handle(error)
        }
        locationsLoading = false
    }

    private struct ManualTripPayload: Encodable {
        struct ResolvesGap: Encodable {
            let priorTripId: String
            let nextTripId: String
        }

        let kind: String
        let containerNumber: String?
        let containerType: String?
        let equipmentType: String?
        let chassisNumber: String?
        let isLoaded: Bool
        let sealNumber: String?
        let originLocationId: String
        let destinationLocationId: String
        let customer: String?
        let pickedUpAt: String
        let droppedOffAt: String
        let notes: String?
        let resolvesGap: ResolvesGap?
    }

    private struct ManualTripResult: Decodable {
        struct TripRef: Decodable { let id: String }
        let trip: TripRef
    }

    private struct ManualSwapPayload: Encodable {
        struct Empty: Encodable {
            let containerNumber: String
            let containerType: String?
            let equipmentType: String?
            let chassisNumber: String?
            let originLocationId: String
            let pickedUpAt: String
        }
        struct Load: Encodable {
            let containerNumber: String
            let containerType: String?
            let equipmentType: String?
            let chassisNumber: String?
            let sealNumber: String
            let destinationLocationId: String
            let droppedOffAt: String
        }

        let empty: Empty
        let load: Load
        let swapLocationId: String
        let swappedAt: String
        let customer: String?
        let notes: String?
        let resolvesGap: ManualTripPayload.ResolvesGap?
    }

    private struct ManualSwapResult: Decodable {
        struct TripRef: Decodable { let id: String }
        let load: TripRef
    }

    private func save() async {
        guard let api = model.api, let originId, let destinationId else { return }
        saving = true
        errorMessage = nil
        defer { saving = false }
        if isSwap {
            await saveSwap(api: api, originId: originId, destinationId: destinationId)
            return
        }

        let trimmedChassis = chassisNumber.trimmingCharacters(in: .whitespaces)
        let trimmedSeal = sealNumber.trimmingCharacters(in: .whitespaces)
        let trimmedCustomer = customer.trimmingCharacters(in: .whitespaces)
        let trimmedNotes = notes.trimmingCharacters(in: .whitespaces)

        let carriesBox = kind == "CONTAINER"
        let payload = ManualTripPayload(
            kind: kind,
            containerNumber: carriesBox ? containerNumber : nil,
            containerType: carriesBox ? containerType : nil,
            equipmentType: carriesBox ? equipmentType : nil,
            chassisNumber: isBobtail || trimmedChassis.isEmpty ? nil : trimmedChassis,
            isLoaded: carriesBox && isLoaded == true,
            sealNumber: (!carriesBox || isLoaded != true || trimmedSeal.isEmpty) ? nil : trimmedSeal,
            originLocationId: originId,
            destinationLocationId: destinationId,
            customer: isBobtail || trimmedCustomer.isEmpty ? nil : trimmedCustomer,
            pickedUpAt: ISO8601DateFormatter().string(from: pickedUpAt),
            droppedOffAt: ISO8601DateFormatter().string(from: droppedOffAt),
            notes: trimmedNotes.isEmpty ? nil : trimmedNotes,
            resolvesGap: gap.map { ManualTripPayload.ResolvesGap(priorTripId: $0.priorTripId, nextTripId: $0.nextTripId) }
        )

        do {
            let result: ManualTripResult = try await api.post("/api/trips/manual", body: payload)
            onSaved(result.trip.id)
        } catch {
            errorMessage = model.handle(error)
        }
    }

    private func saveSwap(api: APIClient, originId: String, destinationId: String) async {
        guard let swapId else { return }
        func clean(_ text: String) -> String? {
            let trimmed = text.trimmingCharacters(in: .whitespaces)
            return trimmed.isEmpty ? nil : trimmed
        }
        let stamp = ISO8601DateFormatter()
        let payload = ManualSwapPayload(
            empty: .init(
                containerNumber: emptyNumber,
                containerType: emptyType,
                equipmentType: emptySize,
                chassisNumber: clean(emptyChassis),
                originLocationId: originId,
                pickedUpAt: stamp.string(from: pickedUpAt)
            ),
            load: .init(
                containerNumber: containerNumber,
                containerType: containerType,
                equipmentType: equipmentType,
                chassisNumber: clean(chassisNumber),
                sealNumber: clean(sealNumber) ?? "",
                destinationLocationId: destinationId,
                droppedOffAt: stamp.string(from: droppedOffAt)
            ),
            swapLocationId: swapId,
            swappedAt: stamp.string(from: swappedAt),
            customer: clean(customer),
            notes: clean(notes),
            resolvesGap: gap.map { ManualTripPayload.ResolvesGap(priorTripId: $0.priorTripId, nextTripId: $0.nextTripId) }
        )
        do {
            let result: ManualSwapResult = try await api.post("/api/trips/manual-swap", body: payload)
            onSaved(result.load.id)
        } catch {
            errorMessage = model.handle(error)
        }
    }
}
