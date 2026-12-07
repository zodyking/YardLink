/**
 * Maintenance reports: the driver's vehicle inspection (DVIR) and the repair
 * ticket that follows each defect until the driver signs off on the fix.
 *
 * Everything the phone and the web console show about an inspection comes
 * from here: the parts of the truck, the defects a driver can pick for each,
 * where on the truck it is (which wheel, which side), how serious each one
 * usually is, and the rules for moving a defect from reported to repaired to
 * checked. The phone keeps no list of its own; it asks the server for this
 * catalog (`GET /api/maintenance/catalog`).
 *
 * The parts follow the federal lists a driver is held to:
 *  - 49 CFR 396.11 (driver vehicle inspection report): service brakes and
 *    trailer brake connections, parking brake, steering, lights and
 *    reflectors, tires, horn, wipers, mirrors, coupling devices, wheels and
 *    rims, emergency equipment;
 *  - 49 CFR 392.7 (equipment the driver must be satisfied is in good order);
 *  - 49 CFR 393 (parts and accessories) and the CVSA out-of-service criteria,
 *    which the suggested severities lean on;
 *  - 49 CFR 396.12 (intermodal equipment roadability), for the chassis.
 *
 * Suggested severities are a starting point the driver can change. They are
 * not a legal ruling on whether the vehicle may run.
 */

/* ============================================================
   Severity
   ============================================================ */

export const MAINTENANCE_SEVERITIES = ['MINOR', 'MAJOR', 'OOS'] as const
export type MaintenanceSeverity = (typeof MAINTENANCE_SEVERITIES)[number]

export const SEVERITY_LABELS: Record<MaintenanceSeverity, string> = {
  MINOR: 'Minor',
  MAJOR: 'Needs repair',
  OOS: 'Out of service',
}

export const SEVERITY_DETAILS: Record<MaintenanceSeverity, string> = {
  MINOR: 'Safe to run. Fix at the next service.',
  MAJOR: 'Fix before the next dispatch.',
  OOS: 'Do not operate until repaired.',
}

const SEVERITY_RANK: Record<MaintenanceSeverity, number> = { MINOR: 0, MAJOR: 1, OOS: 2 }

export function worstSeverity(list: readonly MaintenanceSeverity[]): MaintenanceSeverity | null {
  let worst: MaintenanceSeverity | null = null
  for (const s of list) {
    if (!worst || SEVERITY_RANK[s] > SEVERITY_RANK[worst]) worst = s
  }
  return worst
}

/* ============================================================
   Units, inspection types
   ============================================================ */

export const MAINTENANCE_UNITS = ['TRACTOR', 'CHASSIS', 'CONTAINER'] as const
export type MaintenanceUnit = (typeof MAINTENANCE_UNITS)[number]

export const UNIT_LABELS: Record<MaintenanceUnit, string> = {
  TRACTOR: 'Tractor',
  CHASSIS: 'Chassis',
  CONTAINER: 'Container',
}

export const INSPECTION_TYPES = ['PRE_TRIP', 'POST_TRIP', 'EN_ROUTE'] as const
export type InspectionType = (typeof INSPECTION_TYPES)[number]

export const INSPECTION_TYPE_LABELS: Record<InspectionType, string> = {
  PRE_TRIP: 'Pre-trip inspection',
  POST_TRIP: 'Post-trip inspection',
  EN_ROUTE: 'En-route defect',
}

/* ============================================================
   Positions: where on the truck a defect is
   ============================================================ */

export const POSITION_SETS = {
  side: ['Left (driver side)', 'Right (passenger side)', 'Both sides'],
  frontRear: ['Front', 'Rear', 'Front and rear'],
  corner: ['Front left', 'Front right', 'Rear left', 'Rear right'],
  doors: ['Driver door', 'Passenger door', 'Sleeper door', 'Both cab doors'],
  fuelTank: ['Left tank', 'Right tank', 'Both tanks'],
  tractorLamp: ['Left', 'Right', 'Center', 'Cab roof'],
  steerWheel: ['Left steer', 'Right steer'],
  driveWheel: [
    'Drive 1 left outer', 'Drive 1 left inner', 'Drive 1 right inner', 'Drive 1 right outer',
    'Drive 2 left outer', 'Drive 2 left inner', 'Drive 2 right inner', 'Drive 2 right outer',
  ],
  driveWheelEnd: ['Drive 1 left', 'Drive 1 right', 'Drive 2 left', 'Drive 2 right'],
  tractorBrake: ['Steer left', 'Steer right', 'Drive 1 left', 'Drive 1 right', 'Drive 2 left', 'Drive 2 right'],
  driveAxle: ['Drive 1 (forward)', 'Drive 2 (rear)', 'Both drive axles'],
  chassisWheel: [
    'Axle 1 left outer', 'Axle 1 left inner', 'Axle 1 right inner', 'Axle 1 right outer',
    'Axle 2 left outer', 'Axle 2 left inner', 'Axle 2 right inner', 'Axle 2 right outer',
    'Axle 3 left outer', 'Axle 3 left inner', 'Axle 3 right inner', 'Axle 3 right outer',
  ],
  chassisWheelEnd: ['Axle 1 left', 'Axle 1 right', 'Axle 2 left', 'Axle 2 right', 'Axle 3 left', 'Axle 3 right'],
  chassisAxle: ['Axle 1', 'Axle 2', 'Axle 3'],
  twistLock: ['Front left', 'Front right', 'Rear left', 'Rear right', 'Center (40/45 ft)'],
  landingGear: ['Left leg', 'Right leg', 'Crank / gearbox', 'Both legs'],
  gladHand: ['Service (blue)', 'Emergency (red)', 'Both'],
  containerSide: ['Front wall', 'Left wall', 'Right wall', 'Doors', 'Roof', 'Floor / understructure'],
} as const satisfies Record<string, readonly string[]>

export type PositionSetId = keyof typeof POSITION_SETS

/* ============================================================
   Catalog
   ============================================================ */

export interface DefectPreset {
  label: string
  /** Suggested severity; the driver can change it. */
  severity: MaintenanceSeverity
}

export interface InspectionItem {
  /** Stable id, `zone.item`. Stored on every defect. */
  id: string
  label: string
  /** What to look at, shown under the label. */
  detail?: string
  positions?: PositionSetId
  defects: DefectPreset[]
}

export interface InspectionZone {
  id: string
  unit: MaintenanceUnit
  label: string
  /** One line on what this part of the truck covers. */
  summary: string
  /** SF Symbol the phone shows for the zone. */
  symbol: string
  items: InspectionItem[]
}

/** Shorthand used only to keep the catalog readable. */
const m = (label: string): DefectPreset => ({ label, severity: 'MINOR' })
const r = (label: string): DefectPreset => ({ label, severity: 'MAJOR' })
const x = (label: string): DefectPreset => ({ label, severity: 'OOS' })

/* Defect sets used on more than one zone. */

const TIRE_DEFECTS_STEER: DefectPreset[] = [
  x('Tread depth below 4/32"'),
  x('Flat or audible air leak'),
  x('Cut, bulge or knot exposing cord'),
  x('Tread or sidewall separation'),
  x('Regrooved or recapped tire on steer axle'),
  r('Low inflation (under 50% of max)'),
  r('Sidewall cut or cracking'),
  r('Uneven or cupped wear'),
  r('Embedded object'),
  m('Valve stem cap missing'),
  m('Mismatched tire size or type'),
]

const TIRE_DEFECTS: DefectPreset[] = [
  x('Tread depth below 2/32"'),
  x('Flat or audible air leak'),
  x('Cut, bulge or knot exposing cord'),
  x('Tread or sidewall separation'),
  x('Tire touching another tire or the vehicle'),
  r('Low inflation (under 50% of max)'),
  r('Sidewall cut or cracking'),
  r('Uneven or cupped wear'),
  r('Embedded object between duals'),
  r('Dual tires mismatched in size'),
  m('Valve stem cap missing'),
  m('Rubbing or scuffed sidewall'),
]

const RIM_DEFECTS: DefectPreset[] = [
  x('Cracked or broken rim / wheel'),
  x('Missing or loose lug nut'),
  x('Cracked or broken stud'),
  x('Bent rim or damaged lock ring'),
  r('Rust trails or shiny marks at lug nuts (loose)'),
  r('Lug nut indicator turned'),
  r('Elongated stud holes'),
  r('Welds on rim'),
  m('Hubcap or nut cover missing'),
]

const HUB_DEFECTS: DefectPreset[] = [
  x('Hub seal leaking onto brake'),
  r('Hub seal leaking'),
  r('Oil level low or not visible'),
  r('Hub cap cracked or missing'),
  r('Wheel bearing noise or play'),
  r('Hub running hot'),
  m('Sight glass dirty or cloudy'),
]

const BRAKE_CHAMBER_DEFECTS: DefectPreset[] = [
  x('Brake out of adjustment (pushrod over limit)'),
  x('Air leak at brake chamber'),
  x('Cracked or broken brake chamber'),
  x('Brake chamber missing or disconnected'),
  x('Spring brake caged or not working'),
  r('Broken or missing slack adjuster'),
  r('Slack adjuster over 90° when applied'),
  r('Pushrod stroke near limit'),
  r('Mismatched chamber sizes on same axle'),
  r('Clevis pin or cotter pin missing'),
  r('Dust cap missing'),
]

const BRAKE_FOUNDATION_DEFECTS: DefectPreset[] = [
  x('Brake drum cracked through'),
  x('Brake lining missing or broken'),
  x('Lining worn to 1/4" or less'),
  x('Lining contaminated with oil or grease'),
  x('Brake not working (no lining contact)'),
  r('Drum heat checked or scored'),
  r('Lining cracked'),
  r('Camshaft or S-cam bushing worn'),
  r('Brake dragging or hot'),
  r('Return spring broken or missing'),
]

const AIR_LINE_DEFECTS: DefectPreset[] = [
  x('Air line leaking (audible)'),
  x('Air line cut or cracked through'),
  x('Air line kinked or crushed'),
  r('Air line chafing or rubbing'),
  r('Air line not secured, hanging'),
  r('Fitting loose or leaking'),
  m('Clip or tie missing'),
]

const SUSPENSION_LEAF_DEFECTS: DefectPreset[] = [
  x('Main leaf cracked or broken'),
  x('Leaf spring shifted out of position'),
  x('Spring hanger cracked or broken'),
  x('U-bolt broken or missing'),
  x('Axle shifted (out of alignment)'),
  r('Spring leaf cracked (not main)'),
  r('U-bolt loose'),
  r('Spring bushing worn'),
  r('Equalizer cracked or worn'),
  r('Torque arm or radius rod loose / damaged'),
]

const AIR_SUSPENSION_DEFECTS: DefectPreset[] = [
  x('Air bag deflated or leaking'),
  x('Air bag torn or missing'),
  r('Leveling valve broken or misadjusted'),
  r('Air bag bulging or worn'),
  r('Ride height wrong (truck sitting low)'),
  r('Torque rod bushing worn or loose'),
  r('Shock absorber leaking or broken'),
  m('Shock mount loose'),
]

const LAMP_DEFECTS: DefectPreset[] = [
  r('Not working'),
  r('Lens cracked or broken'),
  r('Lens missing'),
  r('Wrong color'),
  m('Dim or flickering'),
  m('Lens dirty or covered'),
  m('Loose or hanging'),
]

const BRAKE_LAMP_DEFECTS: DefectPreset[] = [
  x('Brake lamps not working (all)'),
  r('One brake lamp not working'),
  r('Lens cracked or broken'),
  r('Lens missing'),
  m('Dim or flickering'),
  m('Loose or hanging'),
]

const TURN_SIGNAL_DEFECTS: DefectPreset[] = [
  x('Turn signal not working'),
  r('Lens cracked or broken'),
  r('Lens missing'),
  r('Flashing too fast or not flashing'),
  m('Dim'),
  m('Loose or hanging'),
]

const REFLECTOR_DEFECTS: DefectPreset[] = [
  r('Conspicuity tape missing (over 25%)'),
  r('Reflector missing'),
  m('Tape peeling or faded'),
  m('Reflector cracked'),
  m('Dirty or painted over'),
]

const MUD_FLAP_DEFECTS: DefectPreset[] = [
  r('Mud flap missing'),
  m('Mud flap torn'),
  m('Hanger bent or broken'),
  m('Mud flap dragging on ground'),
]

const WIRING_DEFECTS: DefectPreset[] = [
  r('Wires bare or chafed'),
  r('Connector corroded or broken'),
  r('Wiring hanging or not secured'),
  m('Loom or conduit damaged'),
]

const FRAME_DEFECTS: DefectPreset[] = [
  x('Frame rail cracked'),
  x('Frame rail broken or bent'),
  x('Crossmember cracked or broken'),
  r('Loose or missing frame bolts'),
  r('Previous weld cracking'),
  r('Heavy rust / scaling'),
  m('Minor surface rust'),
]

const LEAK_DEFECTS: DefectPreset[] = [
  x('Fluid dripping onto exhaust or brakes'),
  r('Active leak (dripping)'),
  r('Wet seep around seal'),
  m('Old residue, no active leak'),
]

/* The zones, in the order a walk-around goes: front, driver side, under,
   coupling, chassis, rear, then the cab. */

export const INSPECTION_CATALOG: InspectionZone[] = [
  {
    id: 't_front',
    unit: 'TRACTOR',
    label: 'Front End & Lights',
    summary: 'Headlamps, front signals, bumper, hood and grille',
    symbol: 'light.beacon.max.fill',
    items: [
      {
        id: 't_front.headlamps',
        label: 'Headlamps (low and high beam)',
        detail: 'Both beams on each side, aim, lens',
        positions: 'side',
        defects: [
          x('Both headlamps out'),
          r('Low beam out'),
          r('High beam out'),
          r('Lens cracked or broken'),
          r('Headlamp aimed wrong'),
          m('Lens fogged or yellowed'),
          m('Loose in housing'),
        ],
      },
      { id: 't_front.turn_signals', label: 'Front turn signals and 4-way flashers', positions: 'side', defects: TURN_SIGNAL_DEFECTS },
      {
        id: 't_front.clearance_lamps',
        label: 'Clearance, identification and marker lamps',
        detail: 'Amber cab roof lamps, front side markers',
        positions: 'tractorLamp',
        defects: LAMP_DEFECTS,
      },
      { id: 't_front.fog_lamps', label: 'Fog and driving lamps', positions: 'side', defects: [r('Not working'), m('Lens cracked or broken'), m('Loose or hanging')] },
      { id: 't_front.reflectors', label: 'Front reflectors', positions: 'side', defects: REFLECTOR_DEFECTS },
      {
        id: 't_front.bumper',
        label: 'Bumper',
        defects: [r('Bumper loose or hanging'), r('Sharp edge sticking out'), m('Bumper bent or dented'), m('Bracket cracked'), m('End cap missing')],
      },
      {
        id: 't_front.hood',
        label: 'Hood, grille and latches',
        defects: [r('Hood latch broken (hood can open)'), r('Hood cracked or broken'), m('Grille cracked or missing'), m('Hood hinge worn'), m('Emblem or trim missing')],
      },
      { id: 't_front.tow_hooks', label: 'Tow hooks and pins', defects: [r('Tow hook cracked or bent'), m('Tow pin missing')] },
      { id: 't_front.license_plate', label: 'Front plate and DOT markings', defects: [r('USDOT number missing or unreadable'), m('Front plate missing'), m('Plate bracket broken')] },
    ],
  },
  {
    id: 't_engine',
    unit: 'TRACTOR',
    label: 'Engine Compartment',
    summary: 'Fluids, belts, hoses, compressor, wiring and leaks',
    symbol: 'engine.combustion.fill',
    items: [
      { id: 't_engine.oil', label: 'Engine oil level', detail: 'Dipstick between add and full', defects: [r('Oil below add mark'), r('Oil milky or contaminated'), m('Oil at add mark'), m('Overfilled')] },
      { id: 't_engine.coolant', label: 'Coolant level and condition', detail: 'Sight glass or reservoir', defects: [r('Coolant below minimum'), r('Coolant leaking'), r('Oil in coolant'), m('Coolant low but visible'), m('Cap seal worn')] },
      { id: 't_engine.power_steering', label: 'Power steering fluid', defects: [r('Fluid below minimum'), r('Pump leaking'), r('Pump whining or groaning'), m('Fluid low but visible')] },
      { id: 't_engine.washer_fluid', label: 'Washer fluid', defects: [m('Washer fluid empty'), m('Reservoir cracked')] },
      {
        id: 't_engine.belts',
        label: 'Drive belts',
        detail: 'Alternator, water pump, compressor, fan',
        defects: [x('Belt missing or broken'), r('Belt cracked or frayed'), r('Belt loose (over 3/4" play)'), r('Belt glazed or squealing'), r('Tensioner or idler pulley worn')],
      },
      {
        id: 't_engine.hoses',
        label: 'Coolant, heater and air hoses',
        defects: [r('Hose leaking'), r('Hose cracked or bulging'), r('Hose clamp loose or missing'), r('Hose rubbing on engine'), m('Hose soft or spongy')],
      },
      {
        id: 't_engine.compressor',
        label: 'Air compressor',
        detail: 'Mounting, drive, governor; builds 85-100 to 120-135 psi',
        defects: [x('Compressor not building air'), r('Slow air build-up'), r('Governor cut-out out of range'), r('Compressor leaking oil'), r('Compressor mount loose'), r('Discharge line damaged')],
      },
      { id: 't_engine.alternator', label: 'Alternator and starter', defects: [r('Not charging'), r('Mount loose or broken'), r('Wiring loose or burnt'), r('Slow or hard cranking')] },
      { id: 't_engine.water_pump', label: 'Water pump and fan', defects: [r('Water pump leaking'), r('Fan blade cracked or bent'), r('Fan clutch not engaging'), r('Fan shroud cracked or loose')] },
      { id: 't_engine.radiator', label: 'Radiator and charge air cooler', defects: [r('Radiator leaking'), r('Charge air cooler leaking'), r('Fins blocked'), m('Fins bent')] },
      { id: 't_engine.air_filter', label: 'Air intake and filter', defects: [r('Intake pipe cracked or loose'), r('Filter restriction gauge in red'), m('Filter housing clamp loose')] },
      { id: 't_engine.leaks', label: 'Oil, fuel and coolant leaks', detail: 'Look under the engine and on the ground', defects: LEAK_DEFECTS },
      { id: 't_engine.wiring', label: 'Engine wiring', defects: WIRING_DEFECTS },
      { id: 't_engine.mounts', label: 'Engine and transmission mounts', defects: [r('Mount broken or cracked'), r('Mount bolts loose or missing'), r('Excessive engine movement')] },
      { id: 't_engine.exhaust_manifold', label: 'Exhaust manifold and turbo', defects: [x('Exhaust leaking into cab'), r('Exhaust manifold leaking'), r('Turbo leaking oil'), r('Turbo whistle or noise'), r('Manifold cracked')] },
      { id: 't_engine.def', label: 'DEF level and system', defects: [r('DEF empty or derate warning'), r('DEF leaking'), m('DEF low'), m('DEF cap missing')] },
    ],
  },
  {
    id: 't_steer',
    unit: 'TRACTOR',
    label: 'Steer Axle & Steering',
    summary: 'Steering linkage, steer tires, wheels, brakes and front suspension',
    symbol: 'steeringwheel',
    items: [
      { id: 't_steer.tires', label: 'Steer tires', detail: 'Tread 4/32" or more, inflation, sidewalls', positions: 'steerWheel', defects: TIRE_DEFECTS_STEER },
      { id: 't_steer.rims', label: 'Steer wheels, rims and lug nuts', positions: 'steerWheel', defects: RIM_DEFECTS },
      { id: 't_steer.hubs', label: 'Steer hub oil seals and bearings', positions: 'steerWheel', defects: HUB_DEFECTS },
      {
        id: 't_steer.steering_box',
        label: 'Steering gear box',
        detail: 'Mounting bolts, leaks, sector shaft',
        defects: [x('Steering box mount bolts loose or missing'), x('Steering box cracked'), r('Steering box leaking'), r('Steering box bracket cracked')],
      },
      {
        id: 't_steer.linkage',
        label: 'Steering linkage',
        detail: 'Pitman arm, drag link, tie rod, tie rod ends, cotter pins',
        positions: 'side',
        defects: [
          x('Tie rod or drag link bent or cracked'),
          x('Loose or missing castle nut'),
          x('Ball joint loose (visible play)'),
          r('Cotter pin missing'),
          r('Tie rod end boot torn'),
          r('Pitman arm loose'),
          m('Grease fitting missing'),
        ],
      },
      { id: 't_steer.kingpins', label: 'Kingpins and steering knuckles', positions: 'steerWheel', defects: [x('Kingpin play over limit'), r('Knuckle cracked'), r('Kingpin bushings worn'), m('Not greased')] },
      { id: 't_steer.brake_chambers', label: 'Steer brake chambers and slack adjusters', positions: 'steerWheel', defects: BRAKE_CHAMBER_DEFECTS },
      { id: 't_steer.brake_drums', label: 'Steer brake drums / rotors and linings', positions: 'steerWheel', defects: BRAKE_FOUNDATION_DEFECTS },
      { id: 't_steer.brake_hoses', label: 'Steer brake hoses and lines', positions: 'steerWheel', defects: AIR_LINE_DEFECTS },
      { id: 't_steer.springs', label: 'Front springs and hangers', positions: 'side', defects: SUSPENSION_LEAF_DEFECTS },
      { id: 't_steer.shocks', label: 'Front shock absorbers', positions: 'side', defects: [r('Shock leaking'), r('Shock broken or missing'), m('Shock bushing worn')] },
      { id: 't_steer.abs', label: 'Steer ABS sensors and wiring', positions: 'steerWheel', defects: [r('ABS sensor wire cut or loose'), r('ABS warning lamp on')] },
    ],
  },
  {
    id: 't_cab',
    unit: 'TRACTOR',
    label: 'Cab Exterior',
    summary: 'Doors, steps, mirrors, windshield, fuel tanks, battery box',
    symbol: 'truck.box.fill',
    items: [
      {
        id: 't_cab.windshield',
        label: 'Windshield and windows',
        detail: 'Cracks in the wiper sweep, chips, tint',
        defects: [r('Crack in driver\'s line of sight'), r('Crack longer than allowed (intersecting cracks)'), r('Damage over 3/4" in wiper area'), m('Chip outside wiper area'), m('Side window cracked'), m('Window will not roll up or down')],
      },
      {
        id: 't_cab.mirrors',
        label: 'Rear-vision mirrors',
        detail: 'West coast, convex, hood mirrors',
        positions: 'side',
        defects: [x('Mirror missing'), r('Mirror glass cracked or broken'), r('Mirror arm loose or will not hold'), r('Heated mirror not working'), m('Mirror bracket bent'), m('Power adjust not working')],
      },
      { id: 't_cab.wipers', label: 'Wiper blades and arms', positions: 'side', defects: [r('Wiper blade torn or missing'), r('Wiper arm bent or weak tension'), m('Blade streaking or chattering')] },
      {
        id: 't_cab.doors',
        label: 'Doors, hinges and latches',
        positions: 'doors',
        defects: [r('Door will not latch shut'), r('Door will not open'), r('Hinge broken'), m('Door seal torn'), m('Lock not working'), m('Door handle broken')],
      },
      {
        id: 't_cab.steps',
        label: 'Steps and grab handles',
        positions: 'side',
        defects: [r('Step broken or missing'), r('Grab handle loose or missing'), r('Step bracket cracked'), m('Step slippery or tread worn')],
      },
      {
        id: 't_cab.fuel_tanks',
        label: 'Fuel tanks, caps and straps',
        positions: 'fuelTank',
        defects: [x('Fuel tank leaking'), x('Fuel cap missing'), x('Tank strap broken (tank loose)'), r('Tank strap loose'), r('Fuel crossover line damaged'), r('Tank dented deeply'), m('Cap gasket worn')],
      },
      {
        id: 't_cab.battery_box',
        label: 'Battery box, cover and batteries',
        defects: [x('Battery loose in box'), r('Battery box cover missing'), r('Battery cracked or leaking'), r('Cable terminal corroded or loose'), m('Battery box step broken')],
      },
      { id: 't_cab.side_markers', label: 'Cab side marker lamps and turn repeaters', positions: 'side', defects: LAMP_DEFECTS },
      { id: 't_cab.fairings', label: 'Fairings, skirts and body panels', positions: 'side', defects: [r('Panel loose or flapping'), m('Panel cracked'), m('Panel missing'), m('Fender cracked or missing')] },
      { id: 't_cab.exhaust_stack', label: 'Exhaust stack and heat shield', defects: [r('Stack loose or clamp broken'), r('Heat shield missing'), m('Rain cap broken')] },
      { id: 't_cab.markings', label: 'Company name and USDOT number (doors)', positions: 'side', defects: [r('USDOT number missing or unreadable'), m('Company name missing or faded')] },
    ],
  },
  {
    id: 't_interior',
    unit: 'TRACTOR',
    label: 'In-Cab & Controls',
    summary: 'Gauges, warning lights, horn, brakes, seat belts, emergency kit, papers',
    symbol: 'gauge.with.dots.needle.67percent',
    items: [
      {
        id: 't_interior.air_gauges',
        label: 'Air pressure gauges and build-up',
        detail: 'Builds 85 to 100 psi within 45 seconds; governor cuts out 120-135 psi',
        defects: [x('Air gauge not working'), x('Air pressure will not build'), r('Air loss over 3 psi/min (brakes released)'), r('Air loss over 4 psi/min (brakes applied)'), r('Slow build-up time'), r('Governor cut-in or cut-out out of range')],
      },
      {
        id: 't_interior.low_air_warning',
        label: 'Low air warning (light and buzzer)',
        detail: 'Comes on at or above 60 psi',
        defects: [x('Low air warning does not come on'), r('Warning comes on below 60 psi'), m('Buzzer not working (light works)')],
      },
      {
        id: 't_interior.parking_brake',
        label: 'Parking brake (spring brakes)',
        detail: 'Holds the truck against a gentle tug; valves pop out 20-45 psi',
        defects: [x('Parking brake will not hold'), x('Spring brakes will not release'), r('Knob does not pop out at low air'), r('Trailer air supply valve not working'), m('Knob cracked or missing')],
      },
      {
        id: 't_interior.service_brakes',
        label: 'Service brakes',
        detail: 'Pedal feel, stops straight, no pull',
        defects: [x('Brakes will not stop the truck'), x('Truck pulls hard to one side'), r('Brake pedal spongy or travels far'), r('Brakes grab or chatter'), r('Trailer hand valve not working'), m('Pedal pad worn')],
      },
      { id: 't_interior.steering_play', label: 'Steering wheel free play', detail: 'Over 10° (about 2" on a 20" wheel) is too much', defects: [x('Steering free play over limit'), r('Steering hard or binding'), r('Steering wheel loose on column'), m('Horn pad loose')] },
      { id: 't_interior.horn', label: 'Horn (city and air)', defects: [r('Horn not working'), m('Air horn not working'), m('Air horn weak')] },
      {
        id: 't_interior.gauges',
        label: 'Gauges and instruments',
        detail: 'Speedometer, oil pressure, coolant temp, voltage, fuel',
        defects: [x('Speedometer not working'), r('Oil pressure gauge not working'), r('Coolant temp gauge not working'), r('Voltmeter not working'), m('Fuel gauge not working'), m('Gauge lights out')],
      },
      {
        id: 't_interior.warning_lamps',
        label: 'Dash warning lamps',
        detail: 'ABS, check engine, stop engine, DEF, low coolant',
        defects: [x('Stop engine lamp on'), r('ABS lamp stays on (tractor)'), r('Trailer ABS lamp on'), r('Check engine lamp on'), r('DEF or DPF lamp on'), r('Low coolant lamp on'), m('Lamp bulb out on dash')],
      },
      { id: 't_interior.wipers_washers', label: 'Wiper and washer controls', defects: [x('Wipers not working (rain/snow)'), r('Wiper speeds not working'), m('Washer not spraying')] },
      { id: 't_interior.defroster', label: 'Defroster and heater', defects: [r('Defroster not working (winter)'), m('Heater not working'), m('A/C not working'), m('Blower fan not working')] },
      { id: 't_interior.seat_belts', label: 'Seat belts', defects: [x('Driver seat belt missing or will not latch'), r('Seat belt torn or frayed'), r('Retractor not working'), m('Passenger belt not working')] },
      { id: 't_interior.seats', label: 'Driver seat', defects: [r('Seat loose on mount'), r('Seat will not adjust or lock'), m('Air seat leaking or sagging'), m('Seat cover torn')] },
      { id: 't_interior.clutch', label: 'Clutch and transmission', defects: [r('Clutch slipping'), r('Clutch free play wrong'), r('Hard shifting or grinding'), r('Jumps out of gear'), m('Shift boot torn')] },
      { id: 't_interior.accelerator', label: 'Accelerator and engine brake', defects: [r('Accelerator sticks'), r('Engine brake not working'), m('Cruise control not working')] },
      {
        id: 't_interior.emergency_kit',
        label: 'Emergency equipment',
        detail: '3 warning triangles, charged and mounted fire extinguisher, spare fuses',
        defects: [x('Fire extinguisher missing'), r('Fire extinguisher discharged or out of date'), r('Fire extinguisher not mounted'), r('Warning triangles missing (need 3)'), m('Spare fuses missing'), m('Triangles damaged')],
      },
      {
        id: 't_interior.documents',
        label: 'Registration, insurance and permits',
        detail: 'Cab card, insurance card, IFTA, annual inspection',
        defects: [r('Registration (cab card) missing or expired'), r('Insurance card missing or expired'), r('Annual inspection expired'), m('IFTA license or decal missing'), m('Permit book incomplete')],
      },
      { id: 't_interior.eld', label: 'ELD and mounting', defects: [r('ELD not working'), m('ELD instruction card missing'), m('Blank log sheets missing'), m('Mount loose')] },
      { id: 't_interior.interior_lights', label: 'Interior and dome lights', defects: [m('Dome light not working'), m('Dash lights not working')] },
      { id: 't_interior.floor', label: 'Cab floor and pedals', defects: [r('Hole in floor (exhaust can enter)'), r('Floor mat bunched under pedals'), m('Loose items under pedals')] },
    ],
  },
  {
    id: 't_drive',
    unit: 'TRACTOR',
    label: 'Drive Axles',
    summary: 'Drive tires, wheels, brakes, suspension and driveline',
    symbol: 'gearshape.2.fill',
    items: [
      { id: 't_drive.tires', label: 'Drive tires', detail: 'Tread 2/32" or more, inflation, spacing between duals', positions: 'driveWheel', defects: TIRE_DEFECTS },
      { id: 't_drive.rims', label: 'Drive wheels, rims and lug nuts', positions: 'driveWheelEnd', defects: RIM_DEFECTS },
      { id: 't_drive.hubs', label: 'Drive hub seals and axle flange', positions: 'driveWheelEnd', defects: [x('Axle seal leaking onto brake'), r('Axle flange gasket leaking'), r('Axle flange bolts loose or missing'), r('Wheel bearing play'), m('Gear oil residue')] },
      { id: 't_drive.brake_chambers', label: 'Drive brake chambers and slack adjusters', positions: 'driveWheelEnd', defects: BRAKE_CHAMBER_DEFECTS },
      { id: 't_drive.brake_drums', label: 'Drive brake drums and linings', positions: 'driveWheelEnd', defects: BRAKE_FOUNDATION_DEFECTS },
      { id: 't_drive.brake_hoses', label: 'Drive brake hoses and lines', positions: 'driveWheelEnd', defects: AIR_LINE_DEFECTS },
      { id: 't_drive.air_suspension', label: 'Air suspension, air bags and shocks', positions: 'driveWheelEnd', defects: AIR_SUSPENSION_DEFECTS },
      { id: 't_drive.springs', label: 'Springs, hangers, U-bolts and torque rods', positions: 'driveAxle', defects: SUSPENSION_LEAF_DEFECTS },
      {
        id: 't_drive.driveshaft',
        label: 'Driveshaft and U-joints',
        detail: 'Main and inter-axle shafts, carrier bearing',
        defects: [x('U-joint loose or broken'), x('Driveshaft bent or dented'), r('Carrier bearing worn'), r('Slip yoke worn'), r('Driveshaft guard missing'), m('U-joint not greased')],
      },
      { id: 't_drive.differential', label: 'Differentials and inter-axle', positions: 'driveAxle', defects: [r('Differential leaking'), r('Differential noise'), r('Breather plugged'), r('Inter-axle lock not working'), m('Gear oil residue')] },
      { id: 't_drive.abs', label: 'Drive ABS sensors and wiring', positions: 'driveWheelEnd', defects: [r('ABS sensor wire cut or loose'), r('ABS modulator leaking')] },
      { id: 't_drive.mud_flaps', label: 'Drive axle mud flaps', positions: 'side', defects: MUD_FLAP_DEFECTS },
    ],
  },
  {
    id: 't_frame',
    unit: 'TRACTOR',
    label: 'Frame & Underside',
    summary: 'Frame rails, air tanks, exhaust, after-treatment and lines',
    symbol: 'square.split.bottomrightquarter.fill',
    items: [
      { id: 't_frame.rails', label: 'Frame rails and crossmembers', positions: 'side', defects: FRAME_DEFECTS },
      {
        id: 't_frame.air_tanks',
        label: 'Air tanks and drain valves',
        detail: 'Drain each tank; oil or water in the air means a problem',
        defects: [x('Air tank leaking'), x('Air tank cracked or loose'), r('Drain valve not working'), r('Oil in air tanks'), r('Heavy water in tanks'), m('Drain cable broken')],
      },
      { id: 't_frame.air_dryer', label: 'Air dryer', defects: [r('Air dryer leaking'), r('Purge valve stuck open'), r('Heater not working (winter)'), m('Cartridge due for change')] },
      { id: 't_frame.air_lines', label: 'Air lines under the truck', defects: AIR_LINE_DEFECTS },
      {
        id: 't_frame.exhaust',
        label: 'Exhaust system',
        detail: 'Pipes, clamps, muffler, hangers',
        defects: [x('Exhaust leak under the cab'), x('Exhaust touching wiring, fuel or air lines'), r('Exhaust pipe cracked or broken'), r('Clamp or hanger broken'), r('Muffler loose'), m('Exhaust soot at joint')],
      },
      { id: 't_frame.aftertreatment', label: 'DPF, SCR and DEF lines', defects: [r('DPF housing leaking'), r('DEF line leaking or frozen'), r('Sensor wire damaged'), r('Excess soot from tailpipe'), m('Heat shield loose')] },
      { id: 't_frame.fuel_lines', label: 'Fuel lines and filters', defects: [x('Fuel line leaking'), r('Fuel line chafing'), r('Fuel filter housing leaking'), m('Water-in-fuel indicator on')] },
      { id: 't_frame.transmission', label: 'Transmission case', defects: [r('Transmission leaking'), r('Cooler line leaking'), m('Oil residue on case')] },
      { id: 't_frame.wiring', label: 'Chassis wiring and battery cables', defects: [x('Battery cable bare against frame'), ...WIRING_DEFECTS] },
      { id: 't_frame.catwalk', label: 'Catwalk / deck plate', defects: [r('Deck plate loose'), r('Deck plate cracked'), m('Deck plate slippery')] },
    ],
  },
  {
    id: 't_coupling',
    unit: 'TRACTOR',
    label: 'Fifth Wheel & Coupling',
    summary: 'Fifth wheel, locking jaws, air and electrical connections to the chassis',
    symbol: 'link.circle.fill',
    items: [
      {
        id: 't_coupling.fifth_wheel_plate',
        label: 'Fifth wheel plate',
        detail: 'Plate, skid plate, cracks, grease',
        defects: [x('Fifth wheel plate cracked'), x('Fifth wheel plate broken'), r('Plate not greased (dry)'), r('Plate worn or gouged'), m('Too much grease or grit')],
      },
      {
        id: 't_coupling.locking_jaws',
        label: 'Locking jaws and kingpin lock',
        detail: 'Jaws closed around the kingpin shank, not the head',
        defects: [x('Jaws not locked around kingpin'), x('Jaws locked on kingpin head'), x('Jaws worn or broken'), r('Lock not seating fully'), r('Space between upper and lower fifth wheel')],
      },
      { id: 't_coupling.release_arm', label: 'Release arm and safety latch', defects: [x('Release arm not in locked position'), r('Safety latch missing'), r('Release handle bent'), m('Handle hard to pull')] },
      {
        id: 't_coupling.mounting',
        label: 'Fifth wheel mounting',
        detail: 'Mounting brackets, bolts, pins, frame',
        defects: [x('Mounting bolts loose or missing (over 20%)'), x('Mounting bracket cracked'), x('Pivot pin missing'), r('Fifth wheel moves on mount'), r('Bushings worn')],
      },
      { id: 't_coupling.slider', label: 'Sliding fifth wheel lock', defects: [x('Slider locking pins not engaged'), r('Slider rack worn or teeth missing'), r('Slider release not working'), m('Air slide cylinder leaking')] },
      {
        id: 't_coupling.glad_hands',
        label: 'Glad hands and seals (tractor side)',
        positions: 'gladHand',
        defects: [x('Glad hand leaking'), x('Glad hand cracked'), r('Seal missing or torn'), r('Glad hand locked improperly'), m('Dummy coupler missing')],
      },
      { id: 't_coupling.air_lines', label: 'Air lines to chassis (service and emergency)', positions: 'gladHand', defects: [...AIR_LINE_DEFECTS, x('Lines crossed (service on emergency)'), r('Lines dragging on catwalk or frame')] },
      {
        id: 't_coupling.electrical',
        label: '7-way electrical cord and plug',
        defects: [r('7-way plug loose or not seated'), r('Pin bent or corroded'), r('Cord cut or exposed wires'), r('Cord dragging'), m('Spring hanger broken')],
      },
      { id: 't_coupling.headache_rack', label: 'Headache rack and lights', defects: [r('Rack loose'), m('Rack lights not working'), m('Line hanger broken')] },
    ],
  },
  {
    id: 't_rear',
    unit: 'TRACTOR',
    label: 'Tractor Rear & Lights',
    summary: 'Tail, brake and turn lamps, reflectors and mud flaps at the back of the tractor',
    symbol: 'light.recessed.fill',
    items: [
      { id: 't_rear.tail_lamps', label: 'Tail lamps', positions: 'side', defects: LAMP_DEFECTS },
      { id: 't_rear.brake_lamps', label: 'Brake lamps', positions: 'side', defects: BRAKE_LAMP_DEFECTS },
      { id: 't_rear.turn_signals', label: 'Rear turn signals and 4-way flashers', positions: 'side', defects: TURN_SIGNAL_DEFECTS },
      { id: 't_rear.reflectors', label: 'Rear reflectors', positions: 'side', defects: REFLECTOR_DEFECTS },
      { id: 't_rear.mud_flaps', label: 'Rear mud flaps', positions: 'side', defects: MUD_FLAP_DEFECTS },
      { id: 't_rear.plate', label: 'Rear plate and plate lamp', defects: [r('Plate missing'), r('Plate lamp out'), m('Plate unreadable (dirty)')] },
      { id: 't_rear.wiring', label: 'Rear lighting wiring', defects: WIRING_DEFECTS },
    ],
  },
  {
    id: 'c_front',
    unit: 'CHASSIS',
    label: 'Chassis Front & Landing Gear',
    summary: 'Gooseneck, upper coupler, kingpin, landing gear, glad hands and front lights',
    symbol: 'arrow.down.to.line.compact',
    items: [
      {
        id: 'c_front.kingpin',
        label: 'Kingpin and upper coupler plate',
        defects: [x('Kingpin bent, worn or cracked'), x('Upper coupler plate cracked'), x('Upper coupler plate bent'), r('Kingpin worn (over 1/8")'), r('Plate gouged or rusted through')],
      },
      {
        id: 'c_front.gooseneck',
        label: 'Gooseneck and front bolster',
        defects: [x('Gooseneck cracked or broken'), x('Front bolster cracked'), r('Previous weld cracking'), r('Bolster bent'), m('Surface rust')],
      },
      {
        id: 'c_front.landing_gear',
        label: 'Landing gear',
        detail: 'Legs, sand shoes, crank handle, gearbox, bracing',
        positions: 'landingGear',
        defects: [r('Leg bent or cracked'), r('Sand shoe missing or broken'), r('Crank handle missing'), r('Crank handle not secured (swinging)'), r('Gearbox will not crank'), r('Cross brace broken'), m('Gear not fully raised'), m('Not greased')],
      },
      {
        id: 'c_front.glad_hands',
        label: 'Glad hands and seals (chassis side)',
        positions: 'gladHand',
        defects: [x('Glad hand leaking'), x('Glad hand cracked'), r('Seal missing or torn'), r('Glad hand bracket broken'), m('Glad hand loose')],
      },
      { id: 'c_front.receptacle', label: '7-way receptacle (nose box)', defects: [r('Receptacle broken'), r('Pins corroded or bent'), r('Spring cover broken'), r('Wiring loose behind box')] },
      { id: 'c_front.front_lamps', label: 'Front clearance and marker lamps', positions: 'side', defects: LAMP_DEFECTS },
      { id: 'c_front.conspicuity', label: 'Front conspicuity tape and reflectors', positions: 'side', defects: REFLECTOR_DEFECTS },
    ],
  },
  {
    id: 'c_frame',
    unit: 'CHASSIS',
    label: 'Chassis Frame & Twist Locks',
    summary: 'Main rails, crossmembers, twist locks, container securement, plates and stickers',
    symbol: 'lock.square.stack.fill',
    items: [
      {
        id: 'c_frame.twist_locks',
        label: 'Twist locks and locking pins',
        detail: 'Every corner locked; handle down and secured',
        positions: 'twistLock',
        defects: [x('Twist lock not engaged'), x('Twist lock broken or missing'), x('Container not seated on locks'), r('Twist lock handle will not lock'), r('Locking pin missing'), r('Twist lock bent'), m('Twist lock stiff (needs grease)')],
      },
      { id: 'c_frame.rails', label: 'Main rails and crossmembers', positions: 'side', defects: FRAME_DEFECTS },
      {
        id: 'c_frame.extendable',
        label: 'Extendable / slider frame (if equipped)',
        defects: [x('Slider pins not locked'), r('Slider pins worn or bent'), r('Slider release handle broken'), m('Slider not greased')],
      },
      { id: 'c_frame.air_lines', label: 'Chassis air lines and fittings', defects: AIR_LINE_DEFECTS },
      { id: 'c_frame.wiring', label: 'Chassis wiring harness', defects: WIRING_DEFECTS },
      { id: 'c_frame.side_markers', label: 'Side marker lamps', positions: 'side', defects: LAMP_DEFECTS },
      { id: 'c_frame.conspicuity', label: 'Side conspicuity tape', positions: 'side', defects: REFLECTOR_DEFECTS },
      {
        id: 'c_frame.inspection_sticker',
        label: 'Annual inspection (FHWA) sticker and registration',
        detail: 'Sticker in date, plate and registration current',
        defects: [x('Annual inspection expired'), r('Annual inspection sticker missing'), r('Registration expired or missing'), m('Sticker unreadable')],
      },
      { id: 'c_frame.id_plate', label: 'Chassis number and IEP ID plate', defects: [r('Chassis number unreadable'), m('IEP ID / roadability info missing')] },
      { id: 'c_frame.mud_flaps', label: 'Chassis mud flaps', positions: 'side', defects: MUD_FLAP_DEFECTS },
    ],
  },
  {
    id: 'c_axles',
    unit: 'CHASSIS',
    label: 'Chassis Axles & Brakes',
    summary: 'Chassis tires, wheels, hubs, brakes and suspension',
    symbol: 'circle.grid.2x1.fill',
    items: [
      { id: 'c_axles.tires', label: 'Chassis tires', detail: 'Tread 2/32" or more, inflation, duals not touching', positions: 'chassisWheel', defects: TIRE_DEFECTS },
      { id: 'c_axles.rims', label: 'Chassis wheels, rims and lug nuts', positions: 'chassisWheelEnd', defects: RIM_DEFECTS },
      { id: 'c_axles.hubs', label: 'Chassis hub oil seals and bearings', positions: 'chassisWheelEnd', defects: HUB_DEFECTS },
      { id: 'c_axles.brake_chambers', label: 'Chassis brake chambers and slack adjusters', positions: 'chassisWheelEnd', defects: BRAKE_CHAMBER_DEFECTS },
      { id: 'c_axles.brake_drums', label: 'Chassis brake drums and linings', positions: 'chassisWheelEnd', defects: BRAKE_FOUNDATION_DEFECTS },
      { id: 'c_axles.brake_hoses', label: 'Chassis brake hoses', positions: 'chassisWheelEnd', defects: AIR_LINE_DEFECTS },
      {
        id: 'c_axles.relay_valve',
        label: 'Relay / emergency valve',
        defects: [x('Chassis brakes will not release'), x('Chassis brakes will not apply on breakaway'), r('Valve leaking'), r('Valve mount broken')],
      },
      { id: 'c_axles.springs', label: 'Springs, hangers and equalizers', positions: 'chassisAxle', defects: SUSPENSION_LEAF_DEFECTS },
      { id: 'c_axles.abs', label: 'Chassis ABS', positions: 'chassisAxle', defects: [r('Chassis ABS lamp stays on'), r('ABS sensor wire cut or loose'), r('ABS valve leaking')] },
      { id: 'c_axles.alignment', label: 'Axle alignment and tracking', defects: [x('Axle shifted on springs'), r('Chassis dog-tracking'), r('Axle U-bolts loose')] },
    ],
  },
  {
    id: 'c_rear',
    unit: 'CHASSIS',
    label: 'Chassis Rear & Lights',
    summary: 'Tail, brake, turn and clearance lamps, plate, underride guard',
    symbol: 'lightbulb.led.fill',
    items: [
      { id: 'c_rear.tail_lamps', label: 'Tail lamps', positions: 'side', defects: LAMP_DEFECTS },
      { id: 'c_rear.brake_lamps', label: 'Brake lamps', positions: 'side', defects: BRAKE_LAMP_DEFECTS },
      { id: 'c_rear.turn_signals', label: 'Rear turn signals and 4-way flashers', positions: 'side', defects: TURN_SIGNAL_DEFECTS },
      { id: 'c_rear.clearance_lamps', label: 'Rear clearance and identification lamps', positions: 'side', defects: LAMP_DEFECTS },
      { id: 'c_rear.plate', label: 'License plate and plate lamp', defects: [r('Plate missing'), r('Plate lamp out'), r('Plate expired'), m('Plate unreadable (dirty)')] },
      {
        id: 'c_rear.underride',
        label: 'Rear impact (underride) guard',
        defects: [x('Underride guard missing'), r('Guard bent or cracked'), r('Guard too high (over 22")'), r('Guard mount broken')],
      },
      { id: 'c_rear.conspicuity', label: 'Rear conspicuity tape and reflectors', defects: REFLECTOR_DEFECTS },
      { id: 'c_rear.bumper', label: 'Rear bolster and bumper', defects: [x('Rear bolster cracked'), r('Rear bolster bent'), m('Bumper bent')] },
    ],
  },
  {
    id: 'k_box',
    unit: 'CONTAINER',
    label: 'Container',
    summary: 'Doors, seal, walls, roof, corner castings and placards',
    symbol: 'shippingbox.fill',
    items: [
      {
        id: 'k_box.doors',
        label: 'Doors, hinges and locking bars',
        defects: [r('Door will not close or lock'), r('Locking bar bent or broken'), r('Hinge broken'), r('Door gasket torn'), m('Locking bar cam stiff'), m('Door handle missing')],
      },
      { id: 'k_box.seal', label: 'Seal', defects: [r('Seal missing'), r('Seal number does not match paperwork'), r('Seal broken or tampered')] },
      {
        id: 'k_box.walls',
        label: 'Walls, roof and floor',
        positions: 'containerSide',
        defects: [r('Hole or tear (light shows through)'), r('Roof dented in (water can pool)'), r('Wall bulging out (load shifted)'), r('Floor broken'), m('Dent'), m('Scrape or paint damage'), m('Graffiti or old labels')],
      },
      { id: 'k_box.corner_castings', label: 'Corner castings', positions: 'corner', defects: [x('Corner casting cracked or broken'), r('Corner casting bent'), r('Previous weld cracking')] },
      { id: 'k_box.placards', label: 'Hazmat placards', defects: [x('Placards missing on hazmat load'), r('Wrong placard for the load'), r('Placard on only some sides'), m('Old placards left on empty')] },
      { id: 'k_box.leaks', label: 'Leaks from the load', defects: [x('Load leaking from container'), r('Odor or stain from inside'), m('Old stain, no active leak')] },
      { id: 'k_box.overweight', label: 'Load and weight', defects: [x('Container overweight'), r('Load shifted (box leaning)'), r('Weight does not match paperwork')] },
      { id: 'k_box.reefer', label: 'Reefer unit (if equipped)', defects: [r('Reefer not holding temperature'), r('Reefer alarm on'), r('Genset fuel low or leaking'), m('Reefer panel damaged')] },
    ],
  },
]

/* ============================================================
   Lookups
   ============================================================ */

const ITEM_INDEX = new Map<string, { zone: InspectionZone, item: InspectionItem }>()
for (const zone of INSPECTION_CATALOG) {
  for (const item of zone.items) ITEM_INDEX.set(item.id, { zone, item })
}

export function findInspectionItem(itemId: string): { zone: InspectionZone, item: InspectionItem } | null {
  return ITEM_INDEX.get(itemId) ?? null
}

export function findInspectionZone(zoneId: string): InspectionZone | null {
  return INSPECTION_CATALOG.find(z => z.id === zoneId) ?? null
}

export function catalogItemCount(): number {
  return ITEM_INDEX.size
}

export function catalogDefectCount(): number {
  let n = 0
  for (const { item } of ITEM_INDEX.values()) n += item.defects.length
  return n
}

/** A position the catalog allows for this item, or null when none is needed. */
export function positionAllowed(item: InspectionItem, position: string | null | undefined): boolean {
  if (!position) return true
  if (!item.positions) return false
  return (POSITION_SETS[item.positions] as readonly string[]).includes(position)
}

/** What the phone and web download: the whole catalog plus the label tables. */
export function maintenanceCatalogPayload() {
  return {
    version: CATALOG_VERSION,
    zones: INSPECTION_CATALOG,
    positionSets: POSITION_SETS,
    severities: MAINTENANCE_SEVERITIES.map(id => ({ id, label: SEVERITY_LABELS[id], detail: SEVERITY_DETAILS[id] })),
    inspectionTypes: INSPECTION_TYPES.map(id => ({ id, label: INSPECTION_TYPE_LABELS[id] })),
    units: MAINTENANCE_UNITS.map(id => ({ id, label: UNIT_LABELS[id] })),
    itemCount: catalogItemCount(),
    defectCount: catalogDefectCount(),
  }
}

/** Bump when items are renamed or removed, so a cached copy is refreshed. */
export const CATALOG_VERSION = 1

/* ============================================================
   Ticket lifecycle
   ============================================================ */

export const DEFECT_STATUSES = ['OPEN', 'IN_REPAIR', 'REPAIRED', 'VERIFIED'] as const
export type DefectStatus = (typeof DEFECT_STATUSES)[number]

export const DEFECT_STATUS_LABELS: Record<DefectStatus, string> = {
  OPEN: 'Open',
  IN_REPAIR: 'In the shop',
  REPAIRED: 'Repaired, needs check',
  VERIFIED: 'Fixed',
}

export const TICKET_STATUSES = ['NO_DEFECTS', 'OPEN', 'IN_REPAIR', 'AWAITING_CHECK', 'CLOSED'] as const
export type TicketStatus = (typeof TICKET_STATUSES)[number]

export const TICKET_STATUS_LABELS: Record<TicketStatus, string> = {
  NO_DEFECTS: 'No defects',
  OPEN: 'Open',
  IN_REPAIR: 'In the shop',
  AWAITING_CHECK: 'Check the repair',
  CLOSED: 'Closed',
}

/**
 * What can happen to a defect. The driver runs their own repairs: "In the
 * shop", then "Fixed", which closes the defect, or "Still needs work" if a
 * fix did not hold. `VERIFY` only finishes defects left "Repaired, needs
 * check" from before drivers marked their own repairs. `NOTE` adds a note or
 * photos and leaves the status as it is.
 */
export const DEFECT_ACTIONS = ['START_REPAIR', 'MARK_REPAIRED', 'VERIFY', 'REOPEN', 'NOTE'] as const
export type DefectAction = (typeof DEFECT_ACTIONS)[number]

export const DEFECT_ACTION_LABELS: Record<DefectAction, string> = {
  START_REPAIR: 'In the shop',
  MARK_REPAIRED: 'Fixed',
  VERIFY: 'Fixed correctly',
  REOPEN: 'Still needs work',
  NOTE: 'Note',
}

const ALLOWED_FROM: Record<Exclude<DefectAction, 'NOTE'>, readonly DefectStatus[]> = {
  START_REPAIR: ['OPEN'],
  MARK_REPAIRED: ['OPEN', 'IN_REPAIR'],
  VERIFY: ['REPAIRED'],
  REOPEN: ['IN_REPAIR', 'REPAIRED', 'VERIFIED'],
}

const ACTION_RESULT: Record<Exclude<DefectAction, 'NOTE'>, DefectStatus> = {
  START_REPAIR: 'IN_REPAIR',
  MARK_REPAIRED: 'VERIFIED',
  VERIFY: 'VERIFIED',
  REOPEN: 'OPEN',
}

/** The status after `action`, or null when the action does not apply from `current`. */
export function nextDefectStatus(current: DefectStatus, action: DefectAction): DefectStatus | null {
  if (action === 'NOTE') return current
  return ALLOWED_FROM[action].includes(current) ? ACTION_RESULT[action] : null
}

/** The actions worth offering on a defect in this status, most likely first. */
export function availableDefectActions(current: DefectStatus): DefectAction[] {
  const order: DefectAction[] = current === 'REPAIRED'
    ? ['VERIFY', 'REOPEN']
    : ['MARK_REPAIRED', 'START_REPAIR', 'VERIFY', 'REOPEN']
  return [...order.filter(a => nextDefectStatus(current, a) !== null), 'NOTE']
}

/** The ticket's status, from the statuses of its defects. */
export function ticketStatus(statuses: readonly DefectStatus[]): TicketStatus {
  if (!statuses.length) return 'NO_DEFECTS'
  if (statuses.includes('OPEN')) return 'OPEN'
  if (statuses.includes('IN_REPAIR')) return 'IN_REPAIR'
  if (statuses.includes('REPAIRED')) return 'AWAITING_CHECK'
  return 'CLOSED'
}

/** Whether the ticket still needs anything done. */
export function ticketIsActive(status: TicketStatus): boolean {
  return status === 'OPEN' || status === 'IN_REPAIR' || status === 'AWAITING_CHECK'
}

export function formatReportNumber(seq: number): string {
  return `MR-${String(Math.max(0, Math.trunc(seq))).padStart(5, '0')}`
}

/* ============================================================
   Plain-text export (SMS, copy)
   ============================================================ */

export interface MaintenanceTextDefect {
  number: number
  zoneLabel: string
  itemLabel: string
  position: string | null
  defect: string
  severity: MaintenanceSeverity
  status: DefectStatus
  notes: string | null
  photoCount: number
}

export interface MaintenanceTextUpdate {
  at: string
  actorName: string
  defectNumber: number | null
  action: DefectAction | 'REPORTED'
  note: string | null
}

export interface MaintenanceTextReport {
  number: string
  inspectionType: InspectionType
  inspectedAt: string
  companyName: string | null
  driverName: string
  tractorNumber: string | null
  chassisNumber: string | null
  containerNumber: string | null
  odometer: number | null
  location: string | null
  status: TicketStatus
  safeToOperate: boolean
  notes: string | null
  defects: MaintenanceTextDefect[]
  updates: MaintenanceTextUpdate[]
}

/** "Dec 5, 2026, 8:07 AM EST" in the company's own time zone. */
export function formatMaintenanceMoment(iso: string, timeZone: string, withYear = true): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return iso
  try {
    return new Intl.DateTimeFormat('en-US', {
      timeZone,
      month: 'short',
      day: 'numeric',
      ...(withYear ? { year: 'numeric' } : {}),
      hour: 'numeric',
      minute: '2-digit',
      timeZoneName: 'short',
    }).format(date)
  }
  catch {
    return date.toISOString()
  }
}

const SEVERITY_MARK: Record<MaintenanceSeverity, string> = { MINOR: '🟡', MAJOR: '🟠', OOS: '⛔' }
const STATUS_MARK: Record<DefectStatus, string> = { OPEN: '🔧', IN_REPAIR: '🛠️', REPAIRED: '🔍', VERIFIED: '✅' }

export function defectTitle(d: Pick<MaintenanceTextDefect, 'zoneLabel' | 'itemLabel' | 'position'>): string {
  return [d.itemLabel, d.position].filter(Boolean).join(' · ')
}

/**
 * The text a driver sends from Messages: who, what truck, when, every defect
 * with its status, and the ticket's history. The same emoji-tagged plain
 * style as a trip update.
 */
export function formatMaintenanceText(report: MaintenanceTextReport, timeZone: string): string {
  const lines: string[] = []
  lines.push(`Maintenance Ticket ${report.number} 🔧`)
  lines.push(`${INSPECTION_TYPE_LABELS[report.inspectionType]} · ${formatMaintenanceMoment(report.inspectedAt, timeZone)}`)
  if (report.companyName) lines.push(report.companyName)
  lines.push(`Driver: ${report.driverName}`)

  const units = [
    report.tractorNumber ? `Tractor ${report.tractorNumber}` : null,
    report.chassisNumber ? `Chassis ${report.chassisNumber}` : null,
    report.containerNumber ? `Container ${report.containerNumber}` : null,
  ].filter(Boolean)
  if (units.length) lines.push(units.join(' · '))
  if (report.odometer != null) lines.push(`Odometer: ${report.odometer.toLocaleString('en-US')} mi`)
  if (report.location) lines.push(`Location: ${report.location}`)

  const oos = report.defects.filter(d => d.severity === 'OOS' && d.status !== 'VERIFIED').length
  if (!report.defects.length) {
    lines.push('Status: No defects found ✅')
  }
  else {
    const count = `${report.defects.length} ${report.defects.length === 1 ? 'defect' : 'defects'}`
    lines.push(`Status: ${TICKET_STATUS_LABELS[report.status]} · ${count}${oos ? ` (${oos} out of service)` : ''}`)
  }
  lines.push(report.safeToOperate ? 'Driver: safe to operate ✅' : 'Driver: NOT safe to operate ⛔')
  if (report.notes) lines.push(`Notes: ${report.notes}`)

  if (report.defects.length) {
    lines.push('')
    lines.push('Defects')
    for (const d of report.defects) {
      lines.push(`${d.number}. ${SEVERITY_MARK[d.severity]} ${d.zoneLabel}: ${defectTitle(d)}`)
      lines.push(`   ${d.defect} (${SEVERITY_LABELS[d.severity].toLowerCase()})`)
      if (d.notes) lines.push(`   "${d.notes}"`)
      const photos = d.photoCount ? ` · ${d.photoCount} ${d.photoCount === 1 ? 'photo' : 'photos'}` : ''
      lines.push(`   ${STATUS_MARK[d.status]} ${DEFECT_STATUS_LABELS[d.status]}${photos}`)
    }
  }

  const history = report.updates.filter(u => u.action !== 'REPORTED')
  if (history.length) {
    lines.push('')
    lines.push('Updates')
    for (const u of history) {
      const which = u.defectNumber != null ? ` #${u.defectNumber}` : ''
      const what = DEFECT_ACTION_LABELS[u.action as DefectAction]
      const note = u.note ? `: ${u.note}` : ''
      lines.push(`${formatMaintenanceMoment(u.at, timeZone, false)} · ${u.actorName} · ${what}${which}${note}`)
    }
  }

  return lines.join('\n')
}
