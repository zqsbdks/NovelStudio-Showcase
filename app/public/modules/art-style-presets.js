// 统一全局画风单源真相（顶部「🎨 全局画风」总开关：全站生图、本章画面、人物立绘、随机角色灵感、扩写词 100% 同步）
// 1. zuki_real     — 东亚写实电影真人（默认）
// 2. portrait_25d  — 东亚 2.5D 半厚涂插画
// 3. game3d_asian  — 东亚 3DCG 游戏风（最终幻想/鸣潮感，纯东亚骨相，零欧美脸）
// 4. wai_anime     — 日系精致二次元动漫
// 5. custom        — 自定义画风词
(function () {
  const LS_KEY = 'novel_studio_book_art_styles_v1';
  const GLOBAL_STYLE_LS_KEY = 'novel_studio_global_art_style_v1';
  const DEFAULT_GLOBAL_PRESET_ID = 'zuki_real';
  const BASE_QUALITY_NEG = 'blurry, low quality, bad anatomy, extra limbs, distorted face, watermark, text';

  const LEGACY_PRESET_ALIAS = {
    follow_portrait: 'portrait_25d',
    semi_25d: 'portrait_25d',
    gloss_25d: 'portrait_25d',
    porcelain_25d: 'portrait_25d',
    anime_cg: 'wai_anime',
    korean_cinema: 'zuki_real',
    jp_film: 'zuki_real',
    dark_mood: 'zuki_real',
    studio_default: 'zuki_real',
    photo_korean: 'zuki_real',
    cg_25d: 'portrait_25d',
  };

  function readLocalStyleMap() {
    try {
      return JSON.parse(localStorage.getItem(LS_KEY) || '{}') || {};
    } catch {
      return {};
    }
  }

  function saveLocalStyle(bookId, presetId, customText) {
    if (!bookId) return;
    try {
      const m = readLocalStyleMap();
      m[bookId] = { presetId: resolvePresetId(presetId), customText: customText || '' };
      localStorage.setItem(LS_KEY, JSON.stringify(m));
    } catch {}
  }

  const PRESETS = [
    {
      id: 'zuki_real',
      label: '📸 东亚写实电影真人',
      shortLabel: '📸 东亚写实真人',
      hint: '默认推荐：纯正东亚写实电影实拍质感，眼睛睫毛与发丝清晰锐利，细腻哑光肤质，绝不 3D、不欧美。',
      apiStyle: '东亚锐利奶油写真',
      illusApiStyle: '东亚电影剧照写实',
      recommendedModel: 'moss-image-bf16',
      mossLoraStrength: 0.8,
      mossPositiveEn:
        'candid photorealistic 35mm cinema still photograph, authentic East Asian facial features, crisp sharp focus on eyes and hair strands, natural velvety matte skin texture, realistic cinematic lighting',
      mossNegEn:
        '3d render, 3dcg, cgi, unreal engine, video game character, anime, illustration, painting, cartoon, cel shading, western face, caucasian, european features, deep-set western eyes, plastic doll, waxy skin, blurry, low quality, bad anatomy, extra limbs, distorted face, watermark, text',
      llmDirectorGuide:
        'Photorealistic candid East Asian 35mm/85mm live-action cinema still photography — real East Asian actors, authentic East Asian facial structure, natural matte skin texture, realistic camera lens depth and cinematic lighting. NEVER describe 3D render, CGI, game graphics, anime, or Western/Caucasian features.',
      frontAnchor:
        '【全书统一画风铁律·东亚写实电影真人】高清锐利东亚奶油肌人像写真，85mm 定焦锐利对焦在眼睛、睫毛与发丝（绝不发糊），细腻天鹅绒哑光肤质（绝无油光反光与塑料感）与纯正东亚柔美骨相（razor-sharp editorial East-Asian portrait photography, crisp 85mm focus on eyes, eyelashes and individual hair strands, velvety matte fair skin with ZERO greasy specular glare and ZERO blur, authentic East-Asian facial proportions）',
      illusFrontAnchor:
        '【全书统一画风铁律·东亚写实电影剧照】自然抓拍电影剧照级东亚真人影像，50mm/85mm 电影定焦锐利对焦在眼睛、睫毛与发丝（绝不发糊），细腻天鹅绒哑光奶油肤质（绝无油光反光与塑料感）与纯正东亚柔美骨相（candid unposed East-Asian 35mm cinema movie still photography — NOT a posed studio portrait or gravure shoot, crisp focus on eyes, eyelashes and individual hair strands, velvety matte fair skin with ZERO greasy specular glare and ZERO blur, authentic East-Asian facial proportions）',
      renderSuffix:
        '（画面渲染风格：高清锐利东亚写实真人写真，眼睛、睫毛与发丝丝丝分明锐利对焦，细腻哑光奶油白皙肤质（零油光反光、零塑料感、零柔焦发虚），85mm 高清电影调色，纯正东亚精致五官骨相；tack-sharp East-Asian editorial portrait photography, crisp eyes and eyelashes, fine hair strands, velvety matte fair skin with ZERO greasy glare and ZERO blur, authentic East-Asian facial proportions）',
      maleRenderSuffix:
        '（画面渲染风格：高清锐利东亚写实真人写真，眼睛与发丝清晰锐利，清爽干净哑光东亚男性肤质、零油光反光、零发虚，纯东亚青年骨相；tack-sharp East-Asian editorial portrait photography, clean matte male skin with ZERO oily glare and ZERO blur, authentic East-Asian facial proportions）',
      illusSuffix:
        '（画面渲染风格：高清锐利东亚写实电影剧照质感，自然抓拍纪实电影镜头而非摆拍写真，眼睛睫毛与发丝锐利清晰、细腻哑光奶油肌零油光零模糊，纯东亚柔美气质；candid unposed East-Asian 35mm cinema movie still photography, crisp eyes and hair strands, velvety matte fair skin with ZERO greasy glare and ZERO blur, authentic East-Asian facial proportions）',
      negExtra:
        'blurry, soft focus blur, hazy, out of focus face, unfocused eyes, motion blur, oily greasy skin, wet oiled face, harsh specular highlight, plastic silicone doll, western face, caucasian, european features, deep-set western eyes, 2d anime, cartoon, 3d render, 3dcg, cgi, unreal engine, harsh studio flash, passport photo, 模糊, 柔焦发虚, 失焦, 油光脸, 涂油塑料肌, 欧美脸, 证件照',
      isNonPhoto: false,
      mediumTag: '高清锐利东亚写实真人人像摄影',
      backdropText:
        '统一极简纯色暖米白清晰背景墙（uniform seamless warm light cream matte backdrop #F1ECE3, crisp sharp subject, NOT pure stark white, no furniture, no clutter），柔和漫射自然窗光',
      lockBackdrop: '极简纯色暖米白背景（#F1ECE3，非纯白）',
      framingLabel: '定妆照',
      stage2Lead:
        'CONVERT <image1> into a razor-sharp high-resolution photorealistic candid unposed East Asian 35mm cinema movie still photograph (high-end Japanese/Korean dramatic film cinematography — NOT a posed studio portrait or gravure shoot, NOT blurry soft-focus and NOT oily plastic): tack-sharp crisp focus on eyes, eyelashes, lips, and individual real human hair strands, ultra-smooth creamy matte-velvet fair skin with gentle diffused warm lamp light, zero greasy oil glare, delicate small refined gorgeous East Asian facial features, subtle natural soft blush (ERASE all harsh red striped blush patches from <image1>). COMPLETELY erase ALL 2D anime ink outlines and render the matched East Asian characters as real living gorgeous East Asian young adults in ultra-crisp HD clarity!',
      stage2Neg:
        'blurry, soft focus blur, hazy, out of focus face, unfocused eyes, 2d, anime, illustration, cartoon, lineart, black outlines, cel shading, anime blush stripes, harsh sweaty oil glare, baby-oil plastic shine, gritty raw pores, acne, wrinkles, amateur flash webcam, western face, caucasian, european features, 模糊, 柔焦发虚',
    },
    {
      id: 'portrait_25d',
      label: '✨ 东亚 2.5D 半厚涂插画',
      shortLabel: '✨ 东亚 2.5D 插画',
      hint: '清透无黑线 2.5D 东亚半厚涂数字 CG 插画，细腻柔润光影与纯东亚五官。',
      apiStyle: '2.5D精致半厚涂CG',
      recommendedModel: 'moss-image-bf16',
      mossLoraStrength: 0.55,
      mossPositiveEn:
        'lineless refined 2.5D East Asian semi-impasto digital painting CG illustration, delicate East Asian facial features, crisp luminous painterly shading, smooth porcelain matte-satin skin, refined brushwork',
      mossNegEn:
        'photorealistic, raw photograph, DSLR photo, real person photo, 3d render, 3dcg, thick black anime outlines, flat 2d cel shading, western face, caucasian, european features, deep-set western eyes, greasy oily skin, blurry, low quality, bad anatomy, extra limbs, distorted face, watermark, text',
      llmDirectorGuide:
        'Lineless refined 2.5D East Asian semi-impasto digital CG illustration — luminous painterly shading, delicate East Asian facial features, silky painted hair, soft artistic lighting. NEVER write raw DSLR photograph, gritty real skin pores, 3D CGI, or thick black 2D anime outlines; NEVER describe Western/Caucasian features.',
      frontAnchor:
        '【全书统一画风铁律·男女与全槽位同画风】精致无黑线 2.5D 东亚清透半厚涂数字 CG 插画，明亮通透柔和立体光影与细腻笔触（lineless refined 2.5D East-Asian semi-impasto digital painting CG illustration, crisp luminous painterly shading matching the character sheet, delicate East-Asian facial features, NO hard black anime outlines, NO flat cel shading, NO Western face）',
      renderSuffix:
        '（画风质感：精致无黑线 2.5D 东亚清透半厚涂 CG，明亮通透立体光影，面颈瓷白清爽无油光斑，裸露曲线柔和微润丝缎光泽，衣物干爽哑光，纯东亚精致五官；lineless 2.5D East-Asian semi-impasto digital painting, crisp luminous shading, non-greasy fair face, subtle satin sheen on curves, dry matte fabric, NO hard black outlines, NO Western features）',
      maleRenderSuffix:
        '（画风质感：与全书女角色同画风的无黑线精致 2.5D 东亚半厚涂 CG，明亮通透立体光影，绝不画成硬黑线二次元或欧美脸；男性肌肤清爽干爽无油光唇彩，衣物哑光；lineless 2.5D East-Asian semi-impasto digital painting matching female sheet, clean matte male skin, dry matte clothes, NO black outlines, NO cel shading, NO Western features）',
      illusSuffix:
        '（画风与质感：精致无黑线 2.5D 东亚清透半厚涂 CG，明亮通透立体光影无雾感无黑线，面颈清爽不油腻，衣物干爽哑光，纯东亚五官；lineless refined 2.5D East-Asian semi-impasto CG, crisp luminous shading, clean non-greasy face and neck, dry matte fabric clothes, NO hard black outlines, NO Western features）',
      negExtra:
        'passport photo, harsh flat flash, thick black outline, hard dark ink lineart, bold black outlines, 2D cel shading, flat anime cel shading, western face, caucasian, european features, deep-set western eyes, gritty dark realistic photo, muddy dark oil painting, hazy, foggy, milky haze, soft focus blur, greasy oily face, wet oiled skin, baby oil skin, oil slick, shiny greasy neck, plastic sheen, silicone doll, waxy skin, ceramic clothes, glazed porcelain clothes, glossy shirt, glossy sweater, shiny knitwear, shiny cotton, plastic clothes, latex fabric, DSLR raw photo, 3d render, 3dcg, 证件照, 硬黑描边, 二次元平涂线条, 欧美脸, 欧美人, 脏暗写实油画, 朦胧雾感, 油腻反光脸, 涂油塑料肌, 陶瓷衣服, 塑料反光衣服',
      isNonPhoto: true,
      mediumTag: '高画质精致无黑线2.5D东亚清透半厚涂CG插画',
      backdropText:
        '干净极简暖金米白纯色清晰插画背景（plain clean warm cream illustration background #F3EBE0, crisp clear lighting, zero haze, no furniture, no clutter），清晰通透立体光影',
      lockBackdrop: '极简暖金米白清晰插画背景（#F3EBE0，非纯白）',
      framingLabel: '角色立绘设定图',
      stage2Lead:
        'CONVERT <image1> into an exquisite refined lineless 2.5D East Asian semi-impasto digital CG illustration matching the EXACT clean, translucent, non-greasy porcelain rendering style and gorgeous beauty aesthetic of the provided character reference portraits — framed as a candid unposed cinematic narrative scene (NOT a posed studio portrait). Smooth luminous painterly shading, refined delicate East Asian facial proportions, silky soft hair strands, subtle soft natural rosy blush (ERASE all harsh red striped anime blush lines from <image1>), warm atmospheric cinematic interior lighting. ZERO hard black anime outlines, ZERO flat cel shading, ZERO Western facial features, ZERO greasy baby-oil glare!',
      stage2Neg:
        'thick black outline, hard dark ink lineart, bold black outlines, 2D flat cel shading, anime blush stripes, harsh striped blush, western face, caucasian, european features, deep-set western eyes, greasy oily face, baby oil skin, plastic silicone doll, harsh skin pores, gritty raw photo',
    },
    {
      id: 'game3d_asian',
      label: '🎮 东亚 3DCG 游戏风',
      shortLabel: '🎮 东亚 3DCG',
      hint: '次世代东亚唯美 3DCG 游戏渲染（最终幻想/鸣潮感），纯东亚精致骨相、柔和次表面通透肤质与立体电影侧逆光，零欧美脸。',
      apiStyle: '东亚3DCG游戏渲染',
      recommendedModel: 'moss-image-bf16',
      mossLoraStrength: 0.55,
      mossPositiveEn:
        'next-gen East Asian AAA 3DCG video game cinematic render (Final Fantasy VII Remake / Wuthering Waves aesthetic), sculpted delicate East Asian facial bone structure, soft subsurface-scattering fair skin, fine physically rendered hair strands, cinematic rim lighting',
      mossNegEn:
        'raw photograph, webcam photo, amateur photo, 2d flat anime, thick black ink outlines, cel shading, western face, caucasian, european bone structure, deep-set western eyes, greasy plastic doll, blurry, low quality, bad anatomy, extra limbs, distorted face, watermark, text',
      llmDirectorGuide:
        'Next-gen AAA East Asian 3DCG video game cinematic render (Final Fantasy / Wuthering Waves style) — sculpted delicate East Asian facial features, luminous subsurface-scattering skin, fine 3D hair strands, dramatic rim lighting. NEVER describe 2D anime outlines, raw real-world photography, or Western/Caucasian features.',
      frontAnchor:
        '【全书统一画风铁律·次世代东亚 3DCG】顶级次世代东亚唯美 3DCG 游戏过场动画渲染风格（如《最终幻想》《鸣潮》质感），纯东亚精致骨相、柔润次表面散射通透肤质与电影级立体侧逆光，绝无欧美脸与 2D 硬黑描边（high-end East-Asian stylized 3D game CG rendering like Final Fantasy and Wuthering Waves, delicate East-Asian facial features, soft subsurface scattering luminous skin, cinematic rim lighting, ZERO Western/Caucasian facial structure, ZERO 2D flat cel outlines）',
      renderSuffix:
        '（画面渲染媒介：次世代东亚唯美 3DCG 游戏过场动画渲染，纯东亚精致小巧骨相、细腻柔润次表面散射肤质、精致丝滑发丝与立体电影侧逆光，零欧美脸、零 2D 平涂硬黑线；high-end East-Asian stylized 3D game CG rendering, Final Fantasy and Wuthering Waves aesthetic, delicate East-Asian facial features, soft subsurface scattering luminous skin, cinematic rim lighting, ZERO Western/Caucasian facial structure, ZERO 2D flat cel outlines）',
      maleRenderSuffix:
        '（画面渲染媒介：次世代东亚唯美 3DCG 游戏过场渲染，清爽干净东亚俊朗青年骨相，柔和次表面通透男肤无油光塑料感，衣物立体哑光织物；high-end East-Asian stylized 3D game CG rendering, clean matte East-Asian male skin, cinematic rim lighting, ZERO Western/Caucasian facial structure, ZERO greasy plastic sheen, ZERO 2D flat outlines）',
      illusSuffix:
        '（画面渲染媒介：次世代东亚唯美 3DCG 游戏渲染（最终幻想/鸣潮感），纯东亚精致骨相、柔和次表面通透肤质与电影立体侧逆光，零欧美脸与硬黑描边；high-end East-Asian stylized 3D game CG rendering, delicate East-Asian facial features, soft subsurface scattering luminous skin, cinematic rim lighting, ZERO Western/Caucasian facial structure, ZERO 2D flat cel outlines）',
      negExtra:
        'raw photograph, webcam photo, amateur photo, western face, caucasian, european features, deep-set western eyes, flat 2d anime, thick black outline, harsh flat flash, passport photo, oily greasy plastic skin, 欧美脸, 欧美人, 证件照, 硬黑描边, 油光塑料肌',
      isNonPhoto: true,
      mediumTag: '次世代东亚唯美3DCG游戏渲染角色立绘',
      backdropText:
        '干净极简暖米灰纯色次世代游戏角色展示背景（plain clean warm muted cream 3D character showcase backdrop #EDE7DF, no furniture, no clutter），柔和电影级立体侧逆光与细腻边缘光',
      lockBackdrop: '极简暖米灰 3D 展示背景（#EDE7DF）',
      framingLabel: '3DCG 角色设定图',
      stage2Lead:
        "CONVERT <image1> into a breathtaking AAA Japanese/Korean next-gen Unreal Engine 5 3D video game cinematic CGI render (Final Fantasy VII Remake / Wuthering Waves aesthetic), framed as a candid unposed cinematic narrative scene (NOT a posed studio portrait): COMPLETELY erase <image1>'s 2D ink outlines and plain anime faces and render sculpted realistic gorgeous 3D character models with delicate East Asian skin rendering, soft luminous subsurface-scattering fair Asian skin, ultra-fine physically rendered silky 3D hair strands, subtle natural warmth (NO harsh red blush patches), cinematic volumetric rim light and shallow 3D bokeh. ZERO Western brow, ZERO deep-set Caucasian eyes, ZERO 2D ink outlines!",
      stage2Neg:
        '2d, flat anime, ink outlines, lineart, cel shading, manga, sketch, low-poly, anime blush stripes, blush stickers, raw amateur webcam photo, gritty acne pores, western face, caucasian, european bone structure, deep-set western eyes, greasy plastic doll',
    },
    {
      id: 'wai_anime',
      label: '🎨 日系精致二次元动漫',
      shortLabel: '🎨 日系二次元',
      hint: '纯正细腻日系二次元动漫 CG 质感，干净纤细线条与通透赛璐璐光影，零真人照片感。',
      apiStyle: '日漫全彩CG',
      recommendedModel: 'moss-image-bf16',
      mossLoraStrength: 0.45,
      mossPositiveEn:
        'high-budget modern Japanese anime CG illustration, crisp fine thin anime lineart, vibrant luminous cel-shaded coloring, sparkling expressive East Asian anime eyes, sleek highlighted anime hair, cinematic anime lighting',
      mossNegEn:
        'photorealistic, photograph, real person, live action, real skin pores, 3d render, 3dcg, cgi, western face, caucasian, american comic, blurry, low quality, bad anatomy, extra limbs, distorted face, watermark, text',
      llmDirectorGuide:
        'Modern high-budget Japanese anime CG illustration (modern anime movie aesthetic) — clean thin anime lineart, expressive luminous anime eyes, vibrant cel shading and rim lighting. NEVER describe photorealism, real camera photography, real skin pores, 3D CGI, or Western/Caucasian features.',
      frontAnchor:
        '【全书统一画风铁律·纯正日系二次元】精致日系二次元动漫全彩 CG 插画，干净纤细勾线与通透赛璐璐厚涂光影，纯日系美型五官（masterpiece Japanese anime cel-shaded CG illustration, crisp fine anime lineart, vibrant luminous eyes, pure East-Asian anime style, NOT photorealistic, NOT 3d render）',
      renderSuffix:
        '（画面渲染媒介：纯正细腻日系二次元动漫全彩赛璐璐厚涂 CG 插画，干净纤细二次元线条、精致通透动漫眼眸与柔和光影，绝非真人照片或 3D 渲染；masterpiece Japanese anime cel-shaded CG illustration, crisp fine anime lineart, vibrant luminous eyes, pure East-Asian anime style, NOT photorealistic, NOT 3d render）',
      maleRenderSuffix:
        '（画面渲染媒介：纯正细腻日系二次元动漫全彩赛璐璐 CG 插画，清爽干净日系少年/青年五官与纤细线条，绝非真人照片或欧美漫风；masterpiece Japanese anime cel-shaded CG illustration, crisp fine anime lineart, East-Asian anime male proportions, NOT photorealistic, NOT 3d render）',
      illusSuffix:
        '（画面渲染媒介：纯正细腻日系二次元动漫全彩 CG 插画，干净纤细二次元线条与通透赛璐璐光影，零真人照片感；masterpiece Japanese anime cel-shaded CG illustration, crisp fine anime lineart, vibrant luminous eyes, pure East-Asian anime style, NOT photorealistic, NOT 3d render）',
      negExtra:
        'photorealistic, photo, photograph, real person, live action, real skin pores, 3d render, 3dcg, cgi, western face, caucasian, american comic, passport photo, 真人照片, 写实摄影, 3D渲染, 欧美脸, 证件照',
      isNonPhoto: true,
      mediumTag: '高画质日系二次元全彩赛璐璐CG插画',
      backdropText:
        '干净极简浅米白纯色二次元立绘背景（plain clean light cream anime illustration background #F1ECE3, no clutter），通透干净二次元平面漫射光',
      lockBackdrop: '极简纯色浅米白二次元立绘背景（#F1ECE3，非纯白）',
      framingLabel: '二次元角色立绘设定图',
      stage2Lead:
        'CONVERT <image1> in-place into a vibrant, ultra-refined high-budget modern Japanese anime CG illustration (modern WAI-Illustrious v16 / Kyoto Animation movie aesthetic — NOT dull pale flat anime and NOT 2.5D semi-realism!): ultra-fine crisp dark/colored anime lineart, rich vibrant colors, luminous warm golden rim lighting with deep cel-shading contrast, sparkling detailed anime eyes, silky highlighted hair, and subtle peach cheek tint (ERASE harsh red striped blush stickers from <image1>). Keep the EXACT pixel composition, body geometry, and head count of <image1> — use the reference portraits ONLY to lock facial identity, hairstyle, mole, glasses, and earrings in-place while rendering 100% in vivid high-contrast modern 2D Japanese anime CG!',
      stage2Neg:
        'ugly plain face, blocky retro anime, amateur anime, harsh red striped blush, blush stickers, photorealistic, photo, real skin pores, 3d render, 3dcg, plastic shiny skin, oily glare, western face, caucasian, american comic, washed out, pale dull lighting, sterile gray wall, flat beige wall, low contrast, muddy flat shading, 2.5d semi-realistic skin',
    },
    {
      id: 'custom',
      label: '✏️ 自定义画风…',
      shortLabel: '✏️ 自定义画风',
      hint: '在输入框填写任意画风词（如水墨国画、黏土、像素、90年代港片），全站所有出图统一遵循该画风。',
      apiStyle: '',
      mossPositiveEn: '',
      mossNegEn: '',
      llmDirectorGuide: '',
      renderSuffix: '',
      illusSuffix: '',
      negExtra: '',
      isNonPhoto: true,
      mediumTag: '',
      backdropText: '',
      lockBackdrop: '干净极简浅米白纯色背景（#F1ECE3，非纯白）',
      framingLabel: '角色设定图',
    },
  ];

  const UNIFIED_STYLES = PRESETS.filter((p) => p.id !== 'custom');
  const PRESET_MAP = new Map(PRESETS.map((p) => [p.id, p]));

  function resolvePresetId(rawId) {
    const clean = String(rawId || '').trim();
    if (!clean) return DEFAULT_GLOBAL_PRESET_ID;
    if (PRESET_MAP.has(clean)) return clean;
    if (LEGACY_PRESET_ALIAS[clean] && PRESET_MAP.has(LEGACY_PRESET_ALIAS[clean])) {
      return LEGACY_PRESET_ALIAS[clean];
    }
    return DEFAULT_GLOBAL_PRESET_ID;
  }

  function dedupeMergeNeg(neg, extra) {
    const out = [];
    const seen = new Set();
    for (const chunk of [neg, extra]) {
      for (const raw of String(chunk || '').split(/[,，]/)) {
        const tok = raw.trim();
        if (!tok) continue;
        const low = tok.toLowerCase();
        if (seen.has(low)) continue;
        seen.add(low);
        out.push(tok);
      }
    }
    return out.join(', ');
  }

  function readGlobalStyleRaw() {
    try {
      const parsed = JSON.parse(localStorage.getItem(GLOBAL_STYLE_LS_KEY) || '{}');
      if (parsed && typeof parsed === 'object') {
        return {
          presetId: resolvePresetId(parsed.presetId || DEFAULT_GLOBAL_PRESET_ID),
          customText: String(parsed.customText || '').trim(),
        };
      }
    } catch {}
    return { presetId: DEFAULT_GLOBAL_PRESET_ID, customText: '' };
  }

  function getGlobalStyleConfig() {
    const raw = readGlobalStyleRaw();
    const preset = PRESET_MAP.get(raw.presetId) || PRESET_MAP.get(DEFAULT_GLOBAL_PRESET_ID);
    const customText = raw.customText || '';
    if (preset.id === 'custom') {
      const boost = buildCustomStyleBoost(customText);
      const cleanWord = customText || 'East Asian artistic illustration';
      const customPositive = boost.isNonPhoto
        ? `strictly ${cleanWord} artistic style medium, authentic East Asian facial features unless specified otherwise, crisp cohesive rendering`
        : `${cleanWord}, authentic East Asian facial features unless specified otherwise, crisp cohesive rendering`;
      const customNeg = dedupeMergeNeg(boost.neg, `western face, caucasian, european features, ${BASE_QUALITY_NEG}`);
      return {
        presetId: 'custom',
        preset,
        customText,
        label: preset.label,
        shortLabel: customText ? `✏️ ${customText.slice(0, 10)}` : preset.shortLabel,
        mossPositiveEn: customPositive,
        mossNegEn: customNeg,
        mossLoraStrength: boost.isNonPhoto ? 0.55 : 0.8,
        llmDirectorGuide: `${cleanWord} art style — ${boost.isNonPhoto ? 'strictly preserve this non-photographic artistic medium across every detail; NEVER drift into live-action photo or 3D CGI.' : 'faithfully maintain this photographic/visual aesthetic across every detail.'} Default Chinese or unspecified characters to authentic East Asian facial features unless explicitly requested otherwise.`,
      };
    }
    return {
      presetId: preset.id,
      preset,
      customText: '',
      label: preset.label,
      shortLabel: preset.shortLabel,
      mossPositiveEn: preset.mossPositiveEn || '',
      mossNegEn: dedupeMergeNeg(preset.mossNegEn || '', BASE_QUALITY_NEG),
      mossLoraStrength: typeof preset.mossLoraStrength === 'number' ? preset.mossLoraStrength : 0.8,
      llmDirectorGuide: preset.llmDirectorGuide || '',
    };
  }

  function setGlobalStyleConfig(presetId, customText) {
    const resolvedId = resolvePresetId(presetId);
    const prev = readGlobalStyleRaw();
    const nextCustom =
      customText !== undefined ? String(customText || '').trim() : prev.customText;
    try {
      localStorage.setItem(
        GLOBAL_STYLE_LS_KEY,
        JSON.stringify({ presetId: resolvedId, customText: nextCustom }),
      );
    } catch {}
    syncGlobalStyleToolbarUI();
    const cfg = getGlobalStyleConfig();
    try {
      window.dispatchEvent(new CustomEvent('novel-studio:global-style-changed', { detail: cfg }));
    } catch {}
    return cfg;
  }

  function stripConflictingMediumLead(promptText, presetId) {
    let out = String(promptText || '').trim();
    if (!out) return '';
    // 先剥离已注入过的任意 PRESETS mossPositiveEn 前缀（保证幂等可反复切换）
    for (const p of PRESETS) {
      if (p.mossPositiveEn && out.toLowerCase().startsWith(p.mossPositiveEn.toLowerCase())) {
        out = out.slice(p.mossPositiveEn.length).replace(/^[\s,，。.]+/, '');
      }
    }
    out = out.replace(/^strictly\s+[^,]+?\s+artistic style medium,\s*authentic East Asian facial features unless specified otherwise,\s*crisp cohesive rendering[\s,，。.]*/i, '');
    out = out.replace(/^(?:free|portrait_25d|wai_anime|game3d_asian|zuki_real)\s*,\s*/i, '');
    const pid = resolvePresetId(presetId);
    if (pid !== 'zuki_real') {
      out = out
        .replace(/^(?:candid\s+)?photorealistic\s+(?:35mm|50mm|85mm)?\s*(?:candid\s+)?(?:cinematic|film|cinema)?\s*(?:still|photograph|photo)?[\s,，.]*/i, '')
        .replace(/^(?:35mm|50mm|85mm)\s+candid\s+(?:cinematic\s+|film\s+)?still[\s,，.]*/i, '')
        .replace(/\b(?:live-action photograph|candid cinematic photograph|photorealistic 35mm|photorealistic 85mm)\b[\s,，]*/gi, '')
        .replace(/\brealistic skin pores\b[\s,，]*/gi, '')
        .replace(/^\s*[,，.]+\s*/, '')
        .trim();
    } else {
      out = out
        .replace(/^(?:(?:high-budget\s+)?modern\s+Japanese\s+anime\s+(?:CG\s+)?illustration|lineless\s+refined\s+2\.5D\s+East\s+Asian\s+semi-impasto\s+digital\s+painting(?:\s+CG\s+illustration)?|next-gen\s+East\s+Asian\s+(?:AAA\s+)?3DCG\s+(?:video\s+)?game(?:\s+cinematic)?\s+render(?:\s*\([^)]*\))?)[\s,，.]*/i, '')
        .replace(/\b(?:3dcg|3d game render|anime illustration|2\.5d digital painting|cel-shaded anime)\b[\s,，]*/gi, '')
        .replace(/^\s*[,，.]+\s*/, '')
        .trim();
    }
    return out;
  }

  function applyGlobalStyleToImagePayload(reqBody) {
    if (!reqBody || typeof reqBody !== 'object') return reqBody;
    const cfg = getGlobalStyleConfig();
    const cleaned = stripConflictingMediumLead(reqBody.prompt || '', cfg.presetId);
    if (cfg.mossPositiveEn) {
      if (cleaned && cleaned.toLowerCase().includes(cfg.mossPositiveEn.toLowerCase().slice(0, 28))) {
        reqBody.prompt = cleaned;
      } else {
        reqBody.prompt = cleaned ? `${cfg.mossPositiveEn}, ${cleaned}` : cfg.mossPositiveEn;
      }
    } else {
      reqBody.prompt = cleaned;
    }
    reqBody.style = 'free';
    reqBody.negativePrompt = dedupeMergeNeg(reqBody.negativePrompt || '', cfg.mossNegEn || '');
    const baseMossLs = typeof cfg.mossLoraStrength === 'number' ? cfg.mossLoraStrength : 0.55;
    const effectiveMossLs = baseMossLs;
    reqBody.qwenLoraScales = {
      ...(reqBody.qwenLoraScales && typeof reqBody.qwenLoraScales === 'object' ? reqBody.qwenLoraScales : {}),
      mossStyleLora: effectiveMossLs,
    };
    return reqBody;
  }

  function syncGlobalStyleToolbarUI() {
    const selectEl = document.getElementById('globalArtStyleSelect');
    const customEl = document.getElementById('globalArtStyleCustomInput');
    const cfg = getGlobalStyleConfig();
    if (selectEl) populateSelectEl(selectEl, cfg.presetId);
    if (customEl) {
      if (document.activeElement !== customEl && customEl.value !== cfg.customText) {
        customEl.value = cfg.customText;
      }
      customEl.classList.toggle('hidden', cfg.presetId !== 'custom');
    }
  }

  function initGlobalStyleToolbar({ onChange } = {}) {
    syncGlobalStyleToolbarUI();
    const selectEl = document.getElementById('globalArtStyleSelect');
    const customEl = document.getElementById('globalArtStyleCustomInput');
    if (selectEl && !selectEl.dataset.nsBound) {
      selectEl.dataset.nsBound = '1';
      selectEl.addEventListener('change', () => {
        const cfg = setGlobalStyleConfig(selectEl.value, customEl ? customEl.value : undefined);
        if (cfg.presetId === 'custom' && customEl) {
          setTimeout(() => customEl.focus(), 0);
        }
        onChange?.(cfg);
      });
    }
    if (customEl && !customEl.dataset.nsBound) {
      customEl.dataset.nsBound = '1';
      customEl.addEventListener('change', () => {
        const cfg = setGlobalStyleConfig('custom', customEl.value.trim());
        onChange?.(cfg);
      });
      customEl.addEventListener('keydown', (ev) => {
        if (ev.key === 'Enter' && !ev.isComposing) {
          ev.preventDefault();
          customEl.blur();
        }
      });
    }
  }

  const ART_MEDIUM_RE =
    /油画|水墨|水彩|插画|漫画|国画|壁画|版画|厚涂|半厚涂|二次元|像素|黏土|粘土|剪纸|刺绣|乐高|积木|毛毡|皮影|浮世绘|赛璐璐|立绘|CG|2\.5D|3DCG|涂鸦|简笔画|火柴人|线稿|素描|铅笔|钢笔|速写|白描|连环画|手帐|oil\s*paint|watercolor|anime|manga|pixel|clay|illustration|comic|sketch|doodle|line\s*art|lineart/i;

  const STRICT_PHOTO_ONLY_RE =
    /摄影|照片|写真|真人|实拍|单反|拍立得|人像照|棚拍|photo|photograph|dslr|polaroid|live[\s-]action/i;

  const PHOTO_STYLE_RE =
    /摄影|照片|写真|真人|写实|实拍|纪实|纪录片|电影|胶片|港片|富士|柯达|拍立得|单反|人像照|棚拍|光影大片|photo|photograph|photorealistic|film|cinematic|realistic|camera|dslr|polaroid|live[\s-]action/i;

  const SIMPLE_DOODLE_STYLE_RE =
    /简笔画|火柴人|涂鸦|手帐|doodle|stick\s*figure|minimalist\s*line/i;

  const FINE_LINE_STYLE_RE =
    /线稿|黑白线|素描|铅笔|钢笔|速写|白描|连环画|sketch|line\s*art|lineart|ink\s*drawing/i;

  const MOOD_PROTECTED_NEUTRAL_KEYS = new Set([
    'portrait', 'fullBody', 'actionPose',
    'outfitCasual', 'outfitDress', 'outfitOL', 'outfitMaid', 'jkUniform', 'sportswear',
    'exprSmile', 'exprSurprise', 'exprPout', 'exprTeary',
  ]);
  const DRAMATIC_MOODY_KEY_RE =
    /^(?:sleepwear|pose|act[A-Z]|exprShy|exprThink|exprDetermined|exprSurprise|exprCalm|exprFocus|exprBattle)$/i;
  const DRAMATIC_MOODY_RE =
    /夜景|雨夜|书房|壁炉|客厅|黄昏|霓虹|台灯|烛光|暮色|月光|窗边|电影院|古堡|阁楼/;
  const DRAMATIC_MOODY_SOFT_RE =
    /沉思|对话|回望|驻足|微笑|凝视|静谧/;
  const DAYTIME_OUTDOOR_RE =
    /操场|教室|走廊|街道|商场|校园|公园|咖啡厅|餐厅|地铁|公交|图书馆|办公室走廊|连衣裙|长裙|短裙|牛仔|街拍|室外|户外|白天|阳光|日常/;

  const MOODY_BEDROOM_BACKDROP =
    '温暖室内暖黄台灯清晰浅景深背景，主体明亮锐利无雾感（cozy warm golden-amber indoor lamp bokeh background, crisp luminous subject, warm golden side rim light）';
  const MOODY_BEDROOM_LOCK_BG =
    '温暖室内暖黄台灯虚化背景（warm indoor lamp bokeh）';
  const MOODY_BEDROOM_NEG_EXTRA =
    'bright flat white studio background, flat bright beige wall, stark clinical studio lighting, sterile white backdrop, flat even lighting, overly dark muddy lighting, pitch black shadows, sunburn red skin, rash on chest, hazy, foggy, soft focus blur, milky haze, bloom glare, ceramic clothes, glossy cotton shirt, 大白平光背景, 棚拍纯色白底, 画面过暗发黑, 晒伤红斑, 朦胧雾感, 柔焦发虚, 陶瓷衣服';

  function isProtectedNeutralSlot(slotKey) {
    return MOOD_PROTECTED_NEUTRAL_KEYS.has(String(slotKey || '').trim());
  }

  function sanitizeDirectorLightingForStyle(lightingText, book) {
    const raw = String(lightingText || '').trim();
    if (!raw) return '';
    const { presetId } = getBookStyleConfig(book);
    if (presetId !== 'portrait_25d') return raw;
    let out = raw
      .replace(/旧式白炽灯昏黄的光线|昏黄的光线|昏暗的?灯光|昏暗发黄|阴暗发灰/g, '清晰通透的柔和暖调室内光线')
      .replace(/面部略显暗淡|脸部略显暗淡|面部偏暗|略显暗淡|略显简陋/g, '面部清晰明亮通透')
      .replace(/油烟|脏旧|阴沉|发灰暗沉/g, '整洁暖调');
    if (!/2\.5D|半厚涂|明亮通透|清晰明亮/.test(out)) {
      out = `${out}，保持与定妆照一致的明亮通透精致无黑线 2.5D 东亚半厚涂光影与清晰白净面部`;
    }
    return out;
  }

  function isSensualMoodySlot(slotKey, promptText) {
    const k = String(slotKey || '').trim();
    if (MOOD_PROTECTED_NEUTRAL_KEYS.has(k)) return false;
    if (k && DRAMATIC_MOODY_KEY_RE.test(k)) return true;
    const txt = String(promptText || '');
    if (!txt) return false;
    if (DRAMATIC_MOODY_RE.test(txt)) return true;
    if (DRAMATIC_MOODY_SOFT_RE.test(txt) && !DAYTIME_OUTDOOR_RE.test(txt)) return true;
    return false;
  }

  function stripBedroomBlockingNegTerms(negText) {
    const blocked = new Set(['cluttered room', 'indoor furniture', '室内家具']);
    return String(negText || '')
      .split(/[,，]\s*/)
      .map((s) => s.trim())
      .filter((s) => s && !blocked.has(s.toLowerCase()))
      .join(', ');
  }

  function getBookStyleConfig(_book) {
    return getGlobalStyleConfig();
  }

  function buildCustomStyleBoost(styleWord) {
    const clean = String(styleWord || '').trim() || '精致东亚视觉画面';
    const hasArtMedium = ART_MEDIUM_RE.test(clean);
    const isExplicitPhoto = PHOTO_STYLE_RE.test(clean) && (!hasArtMedium || STRICT_PHOTO_ONLY_RE.test(clean));
    const isSimpleDoodle = SIMPLE_DOODLE_STYLE_RE.test(clean);
    const isFineLine = !isSimpleDoodle && FINE_LINE_STYLE_RE.test(clean);
    const isNonPhoto = !isExplicitPhoto;
    if (isSimpleDoodle) {
      return {
        isNonPhoto: true,
        isSketch: true,
        apiStyle: `${clean}极简手绘线条画（strictly minimalist hand-drawn ${clean} simple ink line drawing on clean cream paper, flat 2D sketch, NOT a photograph, NOT realistic）`,
        mediumTag: `纯正「${clean}」极简手绘线稿艺术风格（strictly simple 2D hand-drawn line art, zero photorealism）`,
        backdropText: '干净极简浅米白纯色画纸背景（plain clean light cream drawing paper background #F1ECE3, flat 2D paper, no clutter）',
        lockBackdrop: '干净极简浅米白纯色画纸背景（#F1ECE3）',
        framingLabel: `${clean}角色设定图`,
        suffix: `（⚠️ 最高优先级画风指令：整张图必须 100% 为纯正的「${clean}」极简手绘线条画风——简洁清晰黑色/深色手绘轮廓线、极简五官、大面积画纸留白、扁平无写实光影，绝不能画成真人照片、3D渲染或厚涂写真；strictly minimalist hand-drawn ${clean} / simple sketch line art on plain cream paper, flat 2D line drawing, zero photographic realism）`,
        neg: 'photorealistic, photograph, photo, real person, live action, DSLR, camera, realistic skin, realistic hair, realistic eyes, 3d render, cinematic photo, studio photo, detailed shading, oil painting, 真人照片, 写实摄影, 写实人像, 真实皮肤, 照片质感, 3D渲染, 厚涂写实',
      };
    }
    if (isFineLine) {
      return {
        isNonPhoto: true,
        isSketch: true,
        apiStyle: `${clean}精致手绘线稿艺术风格（refined hand-drawn ${clean} pencil/ink illustration on clean cream paper, delicate hatching and fine linework, NOT a photograph）`,
        mediumTag: `纯正「${clean}」精致手绘素描线稿风格（refined hand-drawn pencil/ink linework, zero photorealism）`,
        backdropText: '干净极简浅米白纯色手绘素描纸背景（plain clean light cream sketchbook paper background #F1ECE3, no clutter）',
        lockBackdrop: '干净极简浅米白纯色素描纸背景（#F1ECE3）',
        framingLabel: `${clean}角色设定图`,
        suffix: `（⚠️ 最高优先级画风指令：整张图必须 100% 为纯正精致的「${clean}」手绘线条与排线素描质感——清晰细腻的铅笔/墨线勾勒与克制纸面明暗，绝不能画成真人照片或3D渲染；refined hand-drawn ${clean} pencil/ink illustration on clean cream paper, non-photorealistic）`,
        neg: 'photorealistic, photograph, photo, real person, live action, DSLR, camera, realistic skin pores, 3d render, studio photo, 真人照片, 写实摄影, 写实人像, 照片质感, 3D渲染',
      };
    }
    if (isNonPhoto) {
      return {
        isNonPhoto: true,
        isSketch: false,
        apiStyle: `${clean}艺术风格（strictly ${clean} artistic style artwork, NOT a photograph）`,
        mediumTag: `纯正「${clean}」艺术风格（严禁真人照片质感）`,
        backdropText: `干净极简浅米白纯色艺术画布背景（plain clean light cream art background #F1ECE3 matching ${clean} medium, no clutter）`,
        lockBackdrop: '干净极简浅米白纯色背景（#F1ECE3）',
        framingLabel: `${clean}角色设定图`,
        suffix: `（⚠️ 最高优先级画风指令：整张图必须严格采用纯正「${clean}」的艺术媒介、笔触质感与造型语言呈现，完全脱离真人照片与摄影质感；strictly ${clean} artistic illustration/artwork medium, non-photorealistic）`,
        neg: 'photorealistic, photograph, photo, real person, live action, DSLR, camera, studio photo, 真人照片, 写实摄影, 写实人像, 照片质感',
      };
    }
    return {
      isNonPhoto: false,
      isSketch: false,
      apiStyle: clean,
      mediumTag: `高画质「${clean}」视觉风格`,
      backdropText: '统一极简纯色暖米白背景墙（uniform seamless warm light cream backdrop #F1ECE3, no furniture, no clutter），柔和自然光影',
      lockBackdrop: '极简纯色暖米白背景（#F1ECE3）',
      framingLabel: '定妆照',
      suffix: `（画面渲染风格与色调：严格按照「${clean}」风格呈现整体光影、质感与色彩氛围）`,
      neg: '',
    };
  }

  function getMediumSpec(book, isAnime = false) {
    if (isAnime) {
      const animePreset = PRESET_MAP.get('wai_anime');
      return {
        presetId: 'wai_anime',
        isNonPhoto: true,
        isSketch: false,
        apiStyle: animePreset.apiStyle,
        mediumTag: animePreset.mediumTag,
        backdropText: animePreset.backdropText,
        lockBackdrop: animePreset.lockBackdrop,
        framingLabel: animePreset.framingLabel,
        suffix: animePreset.renderSuffix,
        negExtra: animePreset.negExtra,
      };
    }
    const { presetId, preset, customText } = getBookStyleConfig(book);
    if (presetId === 'custom') {
      const boost = buildCustomStyleBoost(customText);
      return {
        presetId: 'custom',
        customText,
        isNonPhoto: boost.isNonPhoto,
        isSketch: boost.isSketch,
        apiStyle: boost.apiStyle,
        mediumTag: boost.mediumTag,
        backdropText: boost.backdropText,
        lockBackdrop: boost.lockBackdrop,
        framingLabel: boost.framingLabel,
        suffix: boost.suffix,
        negExtra: boost.neg,
      };
    }
    return {
      presetId,
      customText,
      isNonPhoto: Boolean(preset.isNonPhoto),
      isSketch: false,
      apiStyle: preset.apiStyle,
      mediumTag: preset.mediumTag,
      backdropText: preset.backdropText,
      lockBackdrop: preset.lockBackdrop,
      framingLabel: preset.framingLabel,
      suffix: preset.renderSuffix,
      negExtra: preset.negExtra,
    };
  }

  function softenStudioPhotographyTag(text, presetId, customStyleWord = '') {
    let out = String(text || '');
    const resolvedId = resolvePresetId(presetId);
    const spec =
      resolvedId === 'custom'
        ? buildCustomStyleBoost(customStyleWord)
        : PRESET_MAP.get(resolvedId) || PRESET_MAP.get('portrait_25d');
    if (!spec) return out;

    if (spec.isNonPhoto) {
      out = out
        .replace(/棚拍定妆照/g, spec.framingLabel || '角色设定图')
        .replace(/统一极简纯色暖米白棚拍背景墙与同色浅米白哑光地面（[^）]*）/g, spec.backdropText)
        .replace(/暖米白纯色棚拍背景墙?|极简纯色暖米白棚拍背景墙?|暖米白棚拍背景/g, spec.lockBackdrop || '极简纯色暖米白背景')
        .replace(/统一棚拍规范|姿势棚拍规范/g, '统一构图规范')
        .replace(
          /柔和均匀自然棚拍漫射光/g,
          resolvedId === 'portrait_25d'
            ? '清晰通透立体光影与柔和微润丝缎光泽'
            : resolvedId === 'game3d_asian'
              ? '柔和电影级立体侧逆光与细腻边缘光'
              : resolvedId === 'wai_anime'
                ? '通透干净二次元平面漫射光'
                : `契合「${customStyleWord || '手绘'}」风格的简洁画风`,
        )
        .replace(
          /高画质写实人像摄影|高画质写实摄影|高画质写实棚拍|写实人像摄影|写实摄影|写实棚拍|高画质光影质感/g,
          spec.mediumTag || '纯正非摄影插画风格',
        )
        .replace(/close-up\s+photograph\s+of\s+a\s+real\s+(?:woman|man)'s/gi, "close-up artistic illustration of the character's")
        .replace(/studio\s+backdrop/gi, spec.isSketch ? 'plain drawing paper background' : 'clean plain illustration background');
    } else if (resolvedId === 'zuki_real') {
      out = out
        .replace(/棚拍背景墙?/g, '柔焦奶油纯色背景')
        .replace(/高画质写实人像摄影|高画质写实摄影|高画质写实棚拍/g, spec.mediumTag);
    } else if (resolvedId === 'custom' && customStyleWord) {
      out = out.replace(/高画质写实人像摄影|高画质写实摄影|高画质写实棚拍|写实人像摄影|写实摄影|写实棚拍/g, `高画质「${customStyleWord}」风格`);
    }
    return out;
  }

  function mergeNeg(neg, extra) {
    return dedupeMergeNeg(neg, extra);
  }

  function applyStyleToPortraitPayload(reqBody, { book, char, slotKey, isAnime = false } = {}) {
    if (!reqBody || isAnime) return reqBody;
    const { presetId, preset, customText } = getBookStyleConfig(book);

    const hasRefImg =
      Boolean(reqBody.referenceImageBase64) ||
      (Array.isArray(reqBody.referenceImagesBase64) && reqBody.referenceImagesBase64.length > 0);

    let prompt = softenStudioPhotographyTag(reqBody.prompt || '', presetId, customText);
    let neg = String(reqBody.negativePrompt || '').trim();

    if (presetId === 'custom') {
      const boost = buildCustomStyleBoost(customText);
      prompt = `${prompt}。${boost.suffix}`;
      reqBody.style = boost.apiStyle;
      neg = mergeNeg(neg, boost.neg);
    } else if (presetId === 'portrait_25d' && hasRefImg) {
      // 有参考图时锁定人物卡原画风与长相，同时防止油光/欧美脸漂移
      const isMaleRef = /男/.test(String(char?.genderAge || '')) && !/双人同框|女方/.test(prompt);
      prompt = `${prompt}。（画风与锁脸：整体渲染媒介与色彩质感严格与所附人物参考图保持一致，纯东亚精致五官，面颈清爽不油腻，严格执行上述动作与构图）`;
      reqBody.style = '';
      neg = mergeNeg(neg, 'western face, caucasian, european features, greasy oily face, plastic sheen, 欧美脸, 油光脸');
      if (isMaleRef) neg = mergeNeg(neg, 'oily skin, lip gloss, 油腻皮肤');
    } else {
      const isPortrait25d = presetId === 'portrait_25d';
      const isMale = /男/.test(String(char?.genderAge || '')) && !/双人同框|女方/.test(prompt);
      const isAnatomyCloseUpSlot = slotKey === 'refBreasts' || slotKey === 'refVulva' || slotKey === 'refPenis';

      if (isPortrait25d && isSensualMoodySlot(slotKey, prompt)) {
        const beforeSwap = prompt;
        prompt = prompt
          .replace(/干净极简暖金米白纯色(?:柔光|清晰)插画背景（[^）]*）(?:，[^，。；]+(?:光影?|水光))?/g, MOODY_BEDROOM_BACKDROP)
          .replace(/干净极简暖米白纯色插画背景（[^）]*）(?:，柔美立体韩漫插画漫射光)?/g, MOODY_BEDROOM_BACKDROP)
          .replace(/统一极简纯色暖米白背景(?:墙)?(?:与[^（]*?)?（[^）]*）(?:，[^，。；]+光影?)?/g, MOODY_BEDROOM_BACKDROP)
          .replace(/极简暖金米白(?:柔光|清晰)插画背景（[^）]*）/g, MOODY_BEDROOM_LOCK_BG)
          .replace(/极简纯色暖米白(?:插画|棚拍)?背景(?:墙)?（[^）]*）/g, MOODY_BEDROOM_LOCK_BG)
          .replace(/clean plain illustration background/gi, 'cozy warm golden-amber bedroom lamp bokeh background');
        if (prompt === beforeSwap) prompt = `${prompt}。${MOODY_BEDROOM_BACKDROP}`;
        const moodyBoost = isMale
          ? '【暖金卧室清晰水光】床头暖黄台灯侧逆光映亮主体，2.5D东亚自然干爽男肤与哑光衣物（warm bedroom rim-lighting, crisp focus, matte male skin）。'
          : '【暖金卧室清晰光影与微润丝缎肌】床头暖黄台灯清晰侧逆光映亮裸露肌肤微润丝缎光泽，双颊清淡桃粉红晕、面部清爽不油腻（warm golden bedroom rim-lighting, crisp focus, subtle satin sheen, soft rosy blush）。';
        prompt = `${prompt}。${moodyBoost}${isMale && preset.maleRenderSuffix ? preset.maleRenderSuffix : preset.renderSuffix}`;
        reqBody.style = preset.apiStyle;
        neg = stripBedroomBlockingNegTerms(neg);
        neg = mergeNeg(neg, [preset.negExtra, MOODY_BEDROOM_NEG_EXTRA].filter(Boolean).join(', '));
      } else if (isAnatomyCloseUpSlot && isPortrait25d) {
        const macroSkinSuffix = isMale
          ? '（局部微距画风渲染：保持无黑线精致 2.5D 东亚半厚涂干净自然平滑男性肤质与明亮通透立体光影，清爽自然绝不泛油光，绝无硬黑轮廓描边；lineless refined 2.5D East-Asian semi-impasto brushwork, clean natural matte-smooth male painted skin, bright clear luminous shading, NO hard black outlines）'
          : '（局部微距画风渲染：保持无黑线精致 2.5D 东亚半厚涂白皙细腻柔润丝缎肤质与明亮通透立体光影，清爽高级微润绝不泛油腻反光斑，绝无硬黑轮廓描边；lineless refined 2.5D East-Asian semi-impasto brushwork, delicate smooth fair matte-satin painted skin, bright clear luminous shading, NO hard black outlines）';
        prompt = `${prompt}。${macroSkinSuffix}`;
        reqBody.style = preset.apiStyle;
        neg = mergeNeg(neg, preset.negExtra);
        if (slotKey === 'refVulva' || slotKey === 'refPenis') {
          neg = mergeNeg(neg, 'full body, sitting pose, head in frame, face in frame, eyes in frame, upper torso, 全身照, 露出头脸, 完整人物坐姿');
        }
      } else {
        const skinClothSuffix = isMale && preset.maleRenderSuffix ? preset.maleRenderSuffix : preset.renderSuffix;
        prompt = `${prompt}。${skinClothSuffix}`;
        reqBody.style = preset.apiStyle;
        neg = mergeNeg(neg, preset.negExtra);
      }

      if (isMale && isPortrait25d) {
        neg = mergeNeg(neg, 'oily skin, greasy skin, shiny skin, lip gloss, 油腻皮肤, 油光唇彩');
      }

      const skipFrontAnchorForMacro = isAnatomyCloseUpSlot;
      if (!skipFrontAnchorForMacro && preset.frontAnchor && !prompt.includes('【全书统一画风铁律')) {
        prompt = `${preset.frontAnchor}。${prompt}`;
      }
    }

    reqBody.prompt = prompt;
    reqBody.negativePrompt = neg;
    return applyGlobalStyleToImagePayload(reqBody);
  }

  function applyStyleToIllustrationPayload(reqBody, { book, isAnime = false } = {}) {
    if (!reqBody || isAnime) return reqBody;
    const { presetId, preset, customText } = getBookStyleConfig(book);

    const hasRefImg =
      Boolean(reqBody.referenceImageBase64) ||
      (Array.isArray(reqBody.referenceImagesBase64) && reqBody.referenceImagesBase64.length > 0);

    let prompt = softenStudioPhotographyTag(String(reqBody.prompt || '').trim(), presetId, customText);
    let neg = String(reqBody.negativePrompt || '').trim();

    if (presetId === 'custom') {
      const boost = buildCustomStyleBoost(customText);
      prompt = `${prompt}。${boost.suffix}`;
      reqBody.style = boost.apiStyle;
      neg = mergeNeg(neg, boost.neg);
    } else if (presetId === 'portrait_25d' && hasRefImg) {
      prompt = `${prompt}。（画风跟随：整体渲染媒介与色彩质感严格与所附人物参考图保持一致，纯东亚五官、清爽不油腻）`;
      reqBody.style = '';
      neg = mergeNeg(neg, 'western face, caucasian, european features, greasy oily face, plastic sheen, 欧美脸, 油光脸');
    } else {
      const isUndressed =
        /(?:披风|外套脱下|换装|battle damaged|rainy cloak)/i.test(
          prompt,
        );
      prompt = `${prompt}。${preset.illusSuffix || preset.renderSuffix}`;
      reqBody.style = preset.illusApiStyle || preset.apiStyle;
      if (preset.negExtra) {
        let filteredNeg = preset.negExtra;
        if (isUndressed) {
          filteredNeg = filteredNeg
            .split(/\s*,\s*/)
            .filter(
              (tok) =>
                tok &&
                !/^(?:ceramic clothes|glazed porcelain clothes|glossy shirt|glossy sweater|shiny knitwear|shiny cotton|plastic clothes|latex fabric|陶瓷衣服|塑料反光衣服)$/i.test(
                  tok.trim(),
                ),
            )
            .join(', ');
        }
        neg = mergeNeg(neg, filteredNeg);
      }
      const illusAnchor = preset.illusFrontAnchor || preset.frontAnchor;
      if (illusAnchor && !prompt.includes('【全书统一画风铁律')) {
        prompt = `${illusAnchor}。${prompt}`;
      }
    }

    reqBody.prompt = prompt;
    reqBody.negativePrompt = neg;
    return applyGlobalStyleToImagePayload(reqBody);
  }

  function applyStyleToStandalonePayload(reqBody, _styleId) {
    if (!reqBody) return reqBody;
    return applyGlobalStyleToImagePayload(reqBody);
  }

  function populateSelectEl(selectEl, currentPresetId) {
    if (!selectEl) return;
    const needsRebuild =
      selectEl.options.length !== PRESETS.length ||
      Array.from(selectEl.options).some((opt, idx) => opt.value !== PRESETS[idx]?.id);
    if (needsRebuild) {
      selectEl.innerHTML = '';
      for (const p of PRESETS) {
        const opt = document.createElement('option');
        opt.value = p.id;
        opt.textContent = p.label;
        selectEl.appendChild(opt);
      }
    }
    selectEl.value = resolvePresetId(currentPresetId);
  }

  function syncToolbarUI(book) {
    const selectEl = document.getElementById('bookArtStyleSelect');
    const mirrorSel = document.getElementById('illusArtStyleMirrorSelect');
    const customEl = document.getElementById('bookArtStyleCustomInput');
    const mirrorCustomEl = document.getElementById('illusArtStyleCustomInput');
    const hintEl = document.getElementById('bookArtStyleHint');
    const { presetId, preset, customText } = getBookStyleConfig(book);
    if (book && book.artStylePreset !== presetId) {
      book.artStylePreset = presetId;
    }
    if (book && !book.artStyleCustom && customText) {
      book.artStyleCustom = customText;
    }
    if (selectEl) populateSelectEl(selectEl, presetId);
    if (mirrorSel) populateSelectEl(mirrorSel, presetId);
    if (customEl) {
      if (customEl.value !== customText) customEl.value = customText;
      customEl.classList.toggle('hidden', presetId !== 'custom');
    }
    if (mirrorCustomEl) {
      if (mirrorCustomEl.value !== customText) mirrorCustomEl.value = customText;
      mirrorCustomEl.classList.toggle('hidden', presetId !== 'custom');
    }
    if (hintEl) {
      hintEl.textContent = preset.hint || '';
    }
  }

  function getStage2StyleSpec(book, overrideStyleId = '') {
    const ov = String(overrideStyleId || '').trim();
    if (ov === 'free' || ov === '默认自由') {
      return {
        presetId: 'free',
        stage2Lead:
          'REFINE <image1> into a gorgeous ultra-high-quality East Asian visual masterpiece with crisp lighting, natural skin shading, and refined facial beauty faithfully matching the assigned character reference portraits, erasing any heavy red striped anime blush stickers from <image1>.',
        stage2Neg: 'anime blush stripes, harsh striped blush, ugly plain face, western face, caucasian',
      };
    }
    if (ov) {
      const pid = resolvePresetId(ov);
      const p = PRESET_MAP.get(pid) || PRESET_MAP.get('portrait_25d');
      return {
        presetId: p.id,
        stage2Lead: p.stage2Lead || '',
        stage2Neg: p.stage2Neg || p.negExtra || '',
      };
    }
    const { presetId, preset, customText } = getBookStyleConfig(book);
    if (presetId === 'custom') {
      const boost = buildCustomStyleBoost(customText);
      return {
        presetId: 'custom',
        stage2Lead: `CONVERT <image1> into authentic "${customText || 'artistic'}" style: ${boost.suffix}`,
        stage2Neg: boost.neg || 'anime blush stripes, harsh striped blush',
      };
    }
    return {
      presetId: preset.id,
      stage2Lead: preset.stage2Lead || '',
      stage2Neg: preset.stage2Neg || preset.negExtra || '',
    };
  }

  window.NovelArtStyle = {
    PRESETS,
    UNIFIED_STYLES,
    LEGACY_PRESET_ALIAS,
    GLOBAL_STYLE_LS_KEY,
    resolvePresetId,
    saveLocalStyle,
    getGlobalStyleConfig,
    setGlobalStyleConfig,
    syncGlobalStyleToolbarUI,
    initGlobalStyleToolbar,
    applyGlobalStyleToImagePayload,
    stripConflictingMediumLead,
    getBookStyleConfig,
    getStage2StyleSpec,
    getMediumSpec,
    buildCustomStyleBoost,
    isProtectedNeutralSlot,
    sanitizeDirectorLightingForStyle,
    isSensualMoodySlot,
    applyStyleToPortraitPayload,
    applyStyleToIllustrationPayload,
    applyStyleToStandalonePayload,
    syncToolbarUI,
  };
})();
