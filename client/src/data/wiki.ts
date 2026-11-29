export type GuideSection = { h: string; steps: string[] };
export type Guide = {
  slug: string;
  title: string;
  minutes: number;
  summary: string;
  sections: GuideSection[];
  /** Authoritative-source metadata (Phase 3). */
  source: string;
  lastReviewed: string; // ISO date
  region: string;
  language: string;
};

export const GUIDES: Guide[] = [
  {
    slug: "cpr",
    source: "Reviewed against public first-aid guidance",
    lastReviewed: "2026-11-01",
    region: "India",
    language: "en",
    title: "CPR — Chest Compressions",
    minutes: 2,
    summary: "For an unresponsive person who is not breathing normally.",
    sections: [
      {
        h: "1. Check response",
        steps: [
          "Tap the shoulders firmly and shout 'Are you okay?'",
          "If no response, shout for help and send someone to call 112 and find an AED.",
          "Tilt the head back and lift the chin. Look for normal breathing for no more than 10 seconds.",
          "Gasping is not normal breathing — start CPR.",
        ],
      },
      {
        h: "2. Compressions",
        steps: [
          "Kneel beside the person. Place the heel of one hand on the centre of the chest, other hand on top.",
          "Push down 5–6 cm deep, hard and fast.",
          "Use the metronome below: 110 beats per minute (range 100–120).",
          "Let the chest fully rise between compressions. Do not lean on it.",
        ],
      },
      {
        h: "3. Breaths (if trained)",
        steps: [
          "After 30 compressions, give 2 rescue breaths: pinch the nose, seal your mouth over theirs, blow for 1 second until the chest rises.",
          "If untrained or unwilling, continue compressions without stopping.",
        ],
      },
      {
        h: "4. Don't stop",
        steps: [
          "Keep going until an AED arrives, professional help takes over, or the person clearly starts breathing.",
          "Swap compressors every 2 minutes if others are present — quality drops fast with fatigue.",
        ],
      },
    ],
  },
  {
    slug: "bleeding",
    source: "Reviewed against public first-aid guidance",
    lastReviewed: "2026-11-01",
    region: "India",
    language: "en",
    title: "Severe Bleeding",
    minutes: 2,
    summary: "Stopping life-threatening blood loss from a wound or injury.",
    sections: [
      {
        h: "1. Direct pressure",
        steps: [
          "Press hard on the wound with the cleanest cloth available. Use your bare hand if nothing else exists.",
          "If blood soaks through, add more layers on top — never remove the first dressing.",
          "Keep pressing continuously. Most bleeding stops with firm, uninterrupted pressure.",
        ],
      },
      {
        h: "2. Position",
        steps: [
          "Lay the person down to prevent fainting.",
          "Raise the injured limb above heart level if it does not cause more pain or other injury.",
        ],
      },
      {
        h: "3. Tourniquet — last resort",
        steps: [
          "Only for life-threatening bleeding from an arm or leg that pressure cannot stop.",
          "Tie a wide band 5 cm above the wound, tighten until bleeding stops.",
          "Write down the time it was applied and tell responders.",
          "Never loosen it once applied.",
        ],
      },
      {
        h: "4. Shock care",
        steps: [
          "Keep the person warm with clothing or blanket.",
          "Do not give food or drink.",
          "Monitor breathing until help arrives.",
        ],
      },
    ],
  },
  {
    slug: "earthquake",
    source: "Reviewed against public disaster-preparedness guidance",
    lastReviewed: "2026-11-01",
    region: "India",
    language: "en",
    title: "Earthquake",
    minutes: 2,
    summary: "What to do during shaking, if you are trapped, and after.",
    sections: [
      {
        h: "1. During shaking",
        steps: [
          "DROP to your hands and knees before the shaking throws you down.",
          "COVER your head and neck under a sturdy table or beside an inner wall.",
          "HOLD ON until shaking stops. Stay away from windows, mirrors and tall furniture.",
          "If in bed: stay there, cover your head with a pillow.",
        ],
      },
      {
        h: "2. If trapped",
        steps: [
          "Do not light a match — gas may be present.",
          "Tap on a pipe or wall so rescuers can hear you. A whistle carries further than your voice.",
          "Cover your mouth with cloth against dust.",
          "Shout only as a last resort — it inhales dust and drains you.",
          "Conserve phone battery: lower brightness, send one SOS, then wait.",
        ],
      },
      {
        h: "3. After",
        steps: [
          "Expect aftershocks. Move to open ground away from buildings, walls and power lines.",
          "Check others nearby — help people who cannot move on their own first.",
          "Do not enter damaged buildings. Do not use elevators.",
          "If you smell gas, leave the area and do not operate switches.",
        ],
      },
    ],
  },
  {
    slug: "flood",
    source: "Reviewed against public disaster-preparedness guidance",
    lastReviewed: "2026-11-01",
    region: "India",
    language: "en",
    title: "Flood Safety",
    minutes: 2,
    summary: "Moving to safety in rising water and avoiding the deadliest mistakes.",
    sections: [
      {
        h: "1. Moving water kills",
        steps: [
          "Never walk through moving water. 15 cm of moving water can knock an adult down.",
          "Turn around — find higher ground or an elevated route instead of crossing.",
          "60 cm of moving water can float and sweep away a car.",
        ],
      },
      {
        h: "2. Getting high",
        steps: [
          "Move to the highest floor or ground available — never into a closed attic without an exit to the roof.",
          "Keep a marked SOS active on Beacon so rescuers can locate you.",
          "Signal from windows with bright cloth if you cannot move.",
        ],
      },
      {
        h: "3. Electricity and water",
        steps: [
          "Stay away from power lines and electrical panels — water conducts.",
          "Switch off mains only if you can do so without stepping in water.",
        ],
      },
      {
        h: "4. Water and food",
        steps: [
          "Never drink floodwater. If you must, boil it vigorously for at least 1 minute first.",
          "Discard food touched by floodwater.",
        ],
      },
    ],
  },
  {
    slug: "cyclone",
    title: "Cyclone safety",
    minutes: 4,
    summary: "What to do before, during and after a cyclone strikes your area.",
    source: "Reviewed against public disaster-preparedness guidance",
    lastReviewed: "2026-11-20",
    region: "India (coastal)",
    language: "en",
    sections: [
      {
        h: "Before landfall",
        steps: [
          "Move away from the coast if ordered to evacuate — do not wait.",
          "Fill containers with drinking water; charge every device you have.",
          "Tape or board large windows; move indoors away from glass.",
        ],
      },
      {
        h: "During",
        steps: [
          "Stay in the strongest interior room on the lowest floor (above flood level).",
          "Do not go outside during the calm 'eye' — winds return violently.",
          "Keep your Beacon SOS active if trapped or injured.",
        ],
      },
      {
        h: "After",
        steps: [
          "Treat all floodwater as contaminated — boil drinking water.",
          "Do not touch fallen power lines or enter damaged buildings.",
          "Mark hazards on the Beacon map for your neighbours.",
        ],
      },
    ],
  },
  {
    slug: "extreme-heat",
    title: "Extreme heat",
    minutes: 3,
    summary: "Recognizing heat illness and keeping people safe in a heatwave.",
    source: "Reviewed against public heat-action guidance",
    lastReviewed: "2026-11-20",
    region: "India",
    language: "en",
    sections: [
      {
        h: "Prevention",
        steps: [
          "Drink water regularly even if not thirsty; avoid sugary drinks.",
          "Stay indoors 12:00–16:00; use the coolest room in the building.",
          "Check on elderly neighbours twice a day during heatwaves.",
        ],
      },
      {
        h: "Heat exhaustion vs heatstroke",
        steps: [
          "Exhaustion: heavy sweating, weakness, nausea — move to shade, loosen clothing, sip water.",
          "Heatstroke: hot dry skin, confusion, no sweating — THIS IS AN EMERGENCY, cool aggressively and call 108.",
          "Never leave children or pets in parked vehicles.",
        ],
      },
    ],
  },
  {
    slug: "safe-water",
    title: "Safe water and hygiene",
    minutes: 3,
    summary: "Making water safe and preventing disease outbreaks after disasters.",
    source: "Reviewed against public WASH guidance",
    lastReviewed: "2026-11-20",
    region: "India",
    language: "en",
    sections: [
      {
        h: "Making water safe",
        steps: [
          "Boil water at a rolling boil for at least 1 minute (3 minutes above 2000 m).",
          "If you cannot boil: 2 drops of unscented household bleach per litre, wait 30 minutes.",
          "Keep treated water covered and use a clean cup.",
        ],
      },
      {
        h: "Hygiene after disasters",
        steps: [
          "Wash hands with soap before eating and after latrine use — always.",
          "Bury or bag human waste away from water sources if sewers are down.",
          "Report diarrhoea clusters on Beacon chat so responders see the pattern.",
        ],
      },
    ],
  },
  {
    slug: "emergency-kit",
    title: "Emergency kit",
    minutes: 2,
    summary: "Build a 72-hour kit for your household with this checklist.",
    source: "Reviewed against public preparedness checklists",
    lastReviewed: "2026-11-20",
    region: "India",
    language: "en",
    sections: [
      {
        h: "Water and food",
        steps: [
          "4 litres of water per person per day × 3 days.",
          "Ready-to-eat food that needs no cooking (3 days).",
          "Manual can opener and basic utensils.",
        ],
      },
      {
        h: "Safety and documents",
        steps: [
          "First-aid kit, torch, spare batteries, whistle.",
          "Phone power bank and charging cables.",
          "Copies of ID documents in a waterproof bag; cash in small notes.",
          "Any essential medicines for 7 days + prescriptions.",
        ],
      },
    ],
  },
  {
    slug: "post-disaster",
    title: "Post-disaster safety",
    minutes: 3,
    summary: "The dangers do not end when the wind stops or the shaking stops.",
    source: "Reviewed against public recovery-safety guidance",
    lastReviewed: "2026-11-20",
    region: "India",
    language: "en",
    sections: [
      {
        h: "Structural dangers",
        steps: [
          "Expect aftershocks — stay out of visibly damaged buildings.",
          "Smell gas? Leave immediately, do not use switches or open flames, and tell others.",
          "Check on neighbours before self-rescue fatigue sets in.",
        ],
      },
      {
        h: "Family reunification",
        steps: [
          "Use your Beacon family group — statuses update from evidence, not assumptions.",
          "Text instead of calling: networks stay clearer for voice emergencies.",
          "Register missing family through the Missing persons page for responder search.",
        ],
      },
    ],
  },
];

export const EMERGENCY_NUMBER = "112";
