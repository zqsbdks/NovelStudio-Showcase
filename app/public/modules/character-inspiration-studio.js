// 模块：随机角色灵感工坊（100% 原创全年龄向：电影写实 / 2.5D 插画 / 3DCG / 日系二次元角色概念设计）
(function () {
  const TAG_GROUPS = [
    {
      id: 'character',
      label: '🎭 角色设定',
      multi: false,
      tags: [
        { id: 'orig_detective', label: '都市侦探' },
        { id: 'orig_architect', label: '青年建筑师' },
        { id: 'orig_astronomer', label: '星象观测员' },
        { id: 'orig_pilot', label: '星际领航员' },
        { id: 'orig_swordsman', label: '江湖剑客' },
        { id: 'orig_mage', label: '奥术学者' },
        { id: 'orig_musician', label: '大提琴演奏家' },
        { id: 'orig_botanist', label: '秘境植物学家' },
      ],
    },
    {
      id: 'outfit',
      label: '🧥 服饰穿搭',
      multi: true,
      tags: [
        { id: 'trench_coat', label: '复古风衣' },
        { id: 'hanfu_cloak', label: '东方汉服披风' },
        { id: 'cyber_jacket', label: '机能夹克' },
        { id: 'tailored_suit', label: '剪裁西装' },
        { id: 'academic_robe', label: '学院长袍' },
        { id: 'evening_gown', label: '简约礼服' },
        { id: 'knit_casual', label: '针织休闲' },
        { id: 'explorer_gear', label: '户外探险装' },
      ],
    },
    {
      id: 'pose',
      label: '🎬 动作姿态',
      multi: false,
      tags: [
        { id: 'pose_walk', label: '迎风前行' },
        { id: 'pose_turn', label: '回眸驻足' },
        { id: 'pose_read', label: '翻阅古籍' },
        { id: 'pose_window', label: '窗边凝望' },
        { id: 'pose_action', label: '跃动瞬间' },
        { id: 'pose_coffee', label: '闲适小憩' },
      ],
    },
    {
      id: 'focus',
      label: '📷 镜头构图',
      multi: false,
      tags: [
        { id: 'focus_portrait', label: '电影半身特写' },
        { id: 'focus_medium', label: '叙事中景' },
        { id: 'focus_wide', label: '史诗远景' },
        { id: 'focus_low', label: '低机位仰拍' },
        { id: 'focus_rim', label: '逆光剪影' },
      ],
    },
  ];

  const TAG_LABEL_MAP = {};
  for (const g of TAG_GROUPS) {
    for (const t of g.tags) TAG_LABEL_MAP[t.id] = t.label;
  }

  const FANART_ROSTER = [
    { id: 'orig_detective', label: '都市侦探', desc: 'East Asian young detective, calm sharp eyes, dark tidy hair, composed posture' },
    { id: 'orig_architect', label: '青年建筑师', desc: 'East Asian architect, minimalist wire-frame glasses, refined features, thoughtful gaze' },
    { id: 'orig_astronomer', label: '星象观测员', desc: 'East Asian young woman astronomer, wavy dark hair tied back loosely, bright curious eyes' },
    { id: 'orig_pilot', label: '星际领航员', desc: 'East Asian sci-fi navigator, short layered hair, confident calm expression' },
    { id: 'orig_swordsman', label: '江湖剑客', desc: 'East Asian wuxia wanderer, long dark hair in half-ponytail, resolute expression' },
    { id: 'orig_mage', label: '奥术学者', desc: 'East Asian fantasy scholar, braided silver-tinted dark hair, serene focused expression' },
    { id: 'orig_musician', label: '大提琴演奏家', desc: 'East Asian cellist, graceful posture, soft dark hair, poised warm expression' },
    { id: 'orig_botanist', label: '秘境植物学家', desc: 'East Asian field botanist, warm sunlit smile, leather satchel strap over shoulder' },
  ];

  const APPEARANCE_POOL = [
    'East Asian protagonist with crisp refined facial features, natural dark hair, expressive eyes',
    'Young East Asian scholar with warm brown eyes, clean neat hairstyle, gentle determined poise',
    'East Asian traveler with windswept dark hair, observant calm eyes, understated elegance',
    'East Asian creator with delicate features, subtle rim-lit hair strands, thoughtful look',
  ];

  const SETTING_LIGHT_POOL = [
    'rain-kissed neon alley at dusk, shallow depth of field, wet asphalt reflections, teal and amber cinematic lighting',
    'sunlit wooden library with floating dust motes, warm golden afternoon light through tall arched windows',
    'misty bamboo mountain pavilion at sunrise, volumetric sunbeams, calm drifting clouds',
    'futuristic orbital observatory overlooking a blue planet horizon, crisp cool rim lighting',
    'quiet coastal train station at twilight, soft violet sky, glowing vintage platform lamps',
    'cozy corner cafe on an autumn afternoon, maple leaves outside glass window, warm bokeh lights',
    'ancient stone courtyard after rain, soft diffused daylight, mossy lanterns',
    'grand concert hall bathed in a single warm overhead spotlight, atmospheric haze',
  ];

  const OUTFIT_DETAILS = {
    trench_coat: 'structured khaki trench coat over a crisp knit turtleneck, scarf loosely draped',
    hanfu_cloak: 'flowing modern-classic hanfu robe with embroidered dark-teal outer cloak and silver clasp',
    cyber_jacket: 'tailored matte-slate techwear windbreaker with subtle geometric seams and clean backpack strap',
    tailored_suit: 'impeccably tailored charcoal wool suit with crisp white shirt and minimalist lapel pin',
    academic_robe: 'navy wool academy coat with brass buttons, leather belt, and folded notebook tucked in arm',
    evening_gown: 'elegant floor-length satin evening attire in midnight blue with understated silver jewelry',
    knit_casual: 'soft cream cable-knit sweater paired with high-waist pleated trousers and leather boots',
    explorer_gear: 'weathered canvas field jacket, compass pendant, utility satchel, and sturdy trekking boots',
  };

  const HIDDEN_SURPRISE_OUTFITS = [
    { id: 'vintage_wool', label: '复古格纹大衣', desc: 'classic herringbone wool overcoat with leather gloves' },
    { id: 'celestial_robe', label: '星辰斗篷', desc: 'deep indigo traveler cape with subtle gold astrolabe embroidery' },
  ];

  const POSE_VARIANTS = {
    pose_walk: ['striding calmly forward through drifting wind, coat hem gently fluttering'],
    pose_turn: ['pausing mid-step and glancing gently back over one shoulder toward the horizon'],
    pose_read: ['seated quietly beside a desk, turning the page of an open leather-bound journal'],
    pose_window: ['leaning lightly against a tall window frame looking outward at the skyline'],
    pose_action: ['dynamic mid-motion turn with flowing cloak and drifting leaves in the air'],
    pose_coffee: ['relaxed posture holding a warm ceramic cup near a sunlit window table'],
  };

  const HIDDEN_SURPRISE_POSES = [
    { id: 'pose_lantern', label: '提灯夜行', desc: 'holding a softly glowing glass lantern while walking along stone steps' },
  ];

  const FOCUS_VARIANTS = {
    focus_portrait: ['cinematic medium close-up portrait, 85mm lens, shallow bokeh background, crisp eyes'],
    focus_medium: ['narrative medium shot capturing posture, attire, and rich surrounding environment'],
    focus_wide: ['sweeping wide establishing shot balancing character silhouette with grand architecture'],
    focus_low: ['subtle low-angle hero framing emphasizing height, sky backdrop, and flowing cloak'],
    focus_rim: ['atmospheric side-backlit composition with crisp golden rim light outlining hair and shoulders'],
  };

  const HIDDEN_SURPRISE_FOCUSES = [
    { id: 'focus_rain_glass', label: '雨窗前景', desc: 'shot gently through rain-streaked glass with warm interior highlights' },
  ];

  const STYLE_SPECS = {
    zuki_real: {
      id: 'zuki_real',
      label: '东亚写实电影真人',
      prefix: 'cinematic film still photography, realistic East Asian skin texture, natural film grain, sharp lens focus',
    },
    portrait_25d: {
      id: 'portrait_25d',
      label: '东亚 2.5D 半厚涂插画',
      prefix: 'refined East Asian 2.5D semi-realistic digital illustration, painterly soft light, luminous colors, crisp details',
    },
    game3d_asian: {
      id: 'game3d_asian',
      label: '东亚 3DCG 游戏风',
      prefix: 'next-gen East Asian 3DCG game character render, subsurface skin scattering, dramatic rim lighting, crisp fabrics',
    },
    wai_anime: {
      id: 'wai_anime',
      label: '日系精致二次元动漫',
      prefix: 'high-craft modern Japanese anime illustration, clean delicate lineart, rich atmospheric cel shading, vivid lighting',
    },
  };

  const LEGACY_STYLE_ALIAS = {};

  function pick(arr) {
    return arr[Math.floor(Math.random() * arr.length)];
  }

  function normalizeLocked(rawLocked) {
    const out = {};
    if (!rawLocked || typeof rawLocked !== 'object') return out;
    for (const [k, v] of Object.entries(rawLocked)) {
      if (Array.isArray(v)) out[k] = v.filter(Boolean);
      else if (v) out[k] = [String(v)];
    }
    return out;
  }

  function rollCharacterCombo(rawLocked = {}, opts = {}) {
    const locked = normalizeLocked(rawLocked);
    const charPool = FANART_ROSTER;
    const lockedCharIds = locked.character || [];
    const chosenChar = lockedCharIds.length
      ? charPool.find((c) => c.id === lockedCharIds[0]) || pick(charPool)
      : pick(charPool);

    const outfitIds = (locked.outfit && locked.outfit.length)
      ? locked.outfit.slice(0, 2)
      : [pick(Object.keys(OUTFIT_DETAILS))];
    const outfitText = outfitIds
      .map((id) => OUTFIT_DETAILS[id] || HIDDEN_SURPRISE_OUTFITS.find((o) => o.id === id)?.desc || '')
      .filter(Boolean)
      .join(', ');

    const poseId = (locked.pose && locked.pose[0]) || pick(Object.keys(POSE_VARIANTS));
    const poseText = pick(POSE_VARIANTS[poseId] || POSE_VARIANTS.pose_walk);

    const focusId = (locked.focus && locked.focus[0]) || pick(Object.keys(FOCUS_VARIANTS));
    const focusText = pick(FOCUS_VARIANTS[focusId] || FOCUS_VARIANTS.focus_portrait);

    const settingText = pick(SETTING_LIGHT_POOL);
    const lookText = chosenChar?.desc || pick(APPEARANCE_POOL);
    const globalCfg = window.NovelArtStyle?.getGlobalStyleConfig?.();
    const rawStyle = opts.styleId || globalCfg?.presetId || 'zuki_real';
    const styleId = LEGACY_STYLE_ALIAS[rawStyle] || (STYLE_SPECS[rawStyle] ? rawStyle : 'zuki_real');
    const styleSpec = STYLE_SPECS[styleId];

    const prompt = [
      styleSpec.prefix,
      focusText,
      lookText,
      outfitText,
      poseText,
      settingText,
      'masterpiece, ultra detailed, balanced composition, clean anatomy',
    ].join(', ');

    const neg = 'low quality, blurry, watermark, text, logo, extra fingers, extra limbs, distorted face, westernized features, oversaturated';
    const labelParts = [
      chosenChar?.label || '原创角色',
      ...outfitIds.map((id) => TAG_LABEL_MAP[id] || id),
      TAG_LABEL_MAP[poseId] || poseId,
    ];

    return {
      comboKey: `${styleId}|${chosenChar?.id || 'orig'}|${outfitIds.join('+')}|${poseId}|${focusId}`,
      title: labelParts.join(' · '),
      prompt,
      negativePrompt: neg,
      model: opts.model || 'moss-image-bf16',
      style: 'free',
      styleId,
      focusId,
      poseId,
      outfitIds,
      qwenLoraScales: { mossStyleLora: 0.5 },
    };
  }

  function rollMultipleDistinctCombos(rawLocked = {}, count = 4, opts = {}) {
    const target = Math.max(1, Math.min(8, Number(count) || 4));
    const results = [];
    const seenKeys = new Set();
    for (let i = 0; i < target * 10 && results.length < target; i += 1) {
      const c = rollCharacterCombo(rawLocked, opts);
      if (seenKeys.has(c.comboKey) && i < target * 8) continue;
      seenKeys.add(c.comboKey);
      results.push(c);
    }
    return results;
  }

  window.NovelRandomBeauty = {
    TAG_GROUPS,
    TAG_LABEL_MAP,
    FANART_ROSTER,
    APPEARANCE_POOL,
    SETTING_LIGHT_POOL,
    OUTFIT_DETAILS,
    HIDDEN_SURPRISE_OUTFITS,
    POSE_VARIANTS,
    HIDDEN_SURPRISE_POSES,
    FOCUS_VARIANTS,
    HIDDEN_SURPRISE_FOCUSES,
    normalizeLocked,
    rollBeautyCombo: rollCharacterCombo,
    rollCharacterCombo,
    rollMultipleDistinctCombos,
  };
  window.NovelCharacterInspiration = window.NovelRandomBeauty;
})();
