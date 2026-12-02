const ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

const MOUTHS = Object.freeze({
  idle: 'M104 151 Q120 162 136 151',
  thinking: 'M108 153 L132 153',
  buying: 'M106 146 Q120 166 134 146',
  selling: 'M106 158 Q120 144 134 158',
  happy: 'M102 146 Q120 172 138 146',
  sad: 'M104 160 Q120 142 136 160',
  winner: 'M100 144 Q120 178 140 144',
});

export function flyMascotSvg(state = 'idle', label = 'Fly brain') {
  const safeState = Object.hasOwn(MOUTHS, state) ? state : 'idle';
  const mouth = MOUTHS[safeState];
  return `<svg class="fly-mascot fly-mascot--${safeState}" viewBox="0 0 240 240" role="img" aria-label="${esc(label)}" xmlns="http://www.w3.org/2000/svg">
    <title>${esc(label)}</title>
    <circle class="fly-halo" cx="120" cy="122" r="92"/>
    <g class="fly-wings fly-tiny-wings">
      <g class="fly-wing fly-wing-left">
        <ellipse cx="62" cy="142" rx="24" ry="38" transform="rotate(22 62 142)"/>
        <path d="M54 116 Q64 140 52 166"/>
      </g>
      <g class="fly-wing fly-wing-right">
        <ellipse cx="178" cy="142" rx="24" ry="38" transform="rotate(-22 178 142)"/>
        <path d="M186 116 Q176 140 188 166"/>
      </g>
    </g>
    <g class="fly-antennae fly-brain-antennae" fill="none" stroke="currentColor" stroke-width="4" stroke-linecap="round">
      <path d="M104 52 Q94 34 82 31"/>
      <path d="M136 52 Q146 34 158 31"/>
      <circle cx="80" cy="30" r="5" fill="currentColor" stroke="none"/>
      <circle cx="160" cy="30" r="5" fill="currentColor" stroke="none"/>
    </g>
    <path class="fly-brain" d="M120 30 C82 30 62 56 66 84 C52 92 50 116 68 126 C64 148 84 168 108 166 C114 174 126 174 132 166 C156 168 176 148 172 126 C190 116 188 92 174 84 C178 56 158 30 120 30 Z"/>
    <path class="brain-stem" d="M120 42 C118 70 118 78 120 104 C122 130 122 142 120 160" fill="none"/>
    <g class="brain-sulci" fill="none">
      <path d="M80 62 Q96 54 111 64 M77 88 Q94 82 108 92 M82 116 Q98 110 111 120"/>
      <path d="M160 62 Q144 54 129 64 M163 88 Q146 82 132 92 M158 116 Q142 110 129 120"/>
    </g>
    <circle class="fly-blush" cx="82" cy="131" r="8"/>
    <circle class="fly-blush" cx="158" cy="131" r="8"/>
    <g class="fly-eyes">
      <ellipse class="fly-eye" cx="99" cy="111" rx="12" ry="14"/>
      <ellipse class="fly-eye" cx="141" cy="111" rx="12" ry="14"/>
      <g class="fly-pupils">
        <circle cx="101" cy="113" r="5.5"/>
        <circle cx="139" cy="113" r="5.5"/>
        <circle class="fly-glint" cx="103" cy="110" r="2"/>
        <circle class="fly-glint" cx="141" cy="110" r="2"/>
      </g>
    </g>
    <path class="fly-brow" d="M89 93 Q99 87 108 92 M132 92 Q141 87 151 93" fill="none"/>
    <path class="fly-mouth" d="${mouth}" fill="none"/>
    <g class="fly-headset">
      <path d="M74 104 Q74 44 120 44 Q166 44 166 104" fill="none"/>
      <rect x="67" y="98" width="14" height="29" rx="7"/>
      <rect x="159" y="98" width="14" height="29" rx="7"/>
      <path d="M166 126 Q152 147 136 146" fill="none"/>
      <circle cx="134" cy="146" r="5"/>
    </g>
    <path class="fly-tie" d="M111 176 L120 184 L129 176 L126 196 L120 204 L114 196 Z"/>
    <g class="fly-sparkles">
      <path d="M42 66 L47 77 L58 82 L47 87 L42 98 L37 87 L26 82 L37 77 Z"/>
      <path d="M197 139 L201 147 L209 151 L201 155 L197 163 L193 155 L185 151 L193 147 Z"/>
    </g>
  </svg>`;
}

export function flyIconSvg(label = 'Fly brain') {
  return `<svg class="fly-icon" viewBox="0 0 32 32" role="img" aria-label="${esc(label)}" xmlns="http://www.w3.org/2000/svg">
    <title>${esc(label)}</title>
    <path d="M16 5 C8 5 4 10 5 15 C2 17 2 22 5 24 C4 28 8 29 11 28 C13 29 19 29 21 28 C24 29 28 28 27 24 C30 22 30 17 27 15 C28 10 24 5 16 5 Z" fill="currentColor"/>
    <path d="M16 8 C15 13 15 20 16 24 M9 10 C11 9 13 11 14 13 M23 10 C21 9 19 11 18 13" fill="none" stroke="#0b1020" stroke-width="1.1" opacity=".45"/>
    <circle cx="12" cy="16" r="1.8" fill="#0b1020"/>
    <circle cx="20" cy="16" r="1.8" fill="#0b1020"/>
  </svg>`;
}

function esc(value) {
  return String(value).replace(/[&<>"']/g, (char) => ESCAPES[char]);
}
