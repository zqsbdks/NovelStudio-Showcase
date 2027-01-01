// 模块 8（v2）：结构化人物档案面板
// 包含：5大板块快跳筛选栏 + 身份背景黄金三拆 + 说话语气专属框 + 单选/多选快捷词条芯片库 + 按半身照反推外貌接口 + 旧数据双向无损同步
(function () {
  const HAIR_ANCHOR_RE =
    /发|刘海|马尾|丸子头|双马尾|中分|偏分|三七分|寸头|短发|长发|卷发|直发|黑框|眼镜|镜片|项链|锁骨链|耳钉|耳环|耳坠|吊坠|手链|戒指|发卡|发箍|痣|雀斑|酒窝|梨涡|泪痣|胡茬|胡须|喉结|疤痕|胎记/;
  const BODY_BUILD_RE =
    /身材|体型|骨架|肩幅|肩颈|肩宽|双肩|肩膀|腰线|身姿|细腰|腰臀|臀腿|双腿|长腿|四肢|纤细|高挑|瘦小|单薄|苗条|丰腴|健硕|魁梧|匀称|修长|肌肉|比例/;

  const BG_RESIDENCE_RE =
    /住|公寓|室|号房|号楼|小区|合租|同居|独居|租房|宿舍|寝室|搬进|别墅|隔壁|楼上|楼下/;
  const BG_OCCUPATION_RE =
    /大学|学院|学部|系|专业|大一|大二|大三|大四|研究生|在读|就读|考入|社团|摄影社|编程社|学生会|任职|就职|工作|职业|上班|公司|店员|店长|老师|教授|医生|护士|白领|主播|模特|总裁|经理/;
  const BG_ORIGIN_PAST_RE =
    /出生|长大|老家|故乡|童年|从小|儿时|青梅竹马|高中|初中|小学|家境|家庭|父母/;

  // ===== 单选/多选快捷词条库（解决“自己想词想不出来，直接点选即可”痛点） =====
  function getPresetGroups(fieldKey, isMale) {
    if (fieldKey === 'faceSkin') {
      return isMale
        ? [
            {
              title: '脸型轮廓',
              single: true,
              items: ['清隽少年窄脸', '轮廓分明棱角脸', '脸型偏窄，五官平淡', '端正温和方圆脸', '硬朗成熟下颌线'],
            },
            {
              title: '眉眼与神态',
              single: false,
              items: ['剑眉星目眼神深邃', '单眼皮狭长瑞凤眼', '眉眼间距较宽，双眼偏小', '眉眼干净温和', '眼神沉稳锐利', '目光常带局促闪躲'],
            },
            {
              title: '鼻唇特征',
              single: false,
              items: ['鼻梁高挺薄唇', '鼻梁低平，嘴唇薄', '唇线清晰干净'],
            },
            {
              title: '肤色质感',
              single: true,
              items: ['干净偏白少年肤色', '肤色偏白略带黄调', '健康自然小麦肤色', '阳光古铜色肌肤'],
            },
          ]
        : [
            {
              title: '脸型轮廓',
              single: true,
              items: ['鹅蛋脸型', '精致小巧瓜子脸', '清纯圆润娃娃脸', '清冷高级方圆脸', '甜美心形脸'],
            },
            {
              title: '眉眼与眼神',
              single: false,
              items: ['眉形自然柔和', '深棕色杏眼、眼尾微垂、双眼皮', '水润含情桃花眼', '清冷狭长丹凤眼', '灵动无辜圆鹿眼', '纤长卷翘睫毛'],
            },
            {
              title: '鼻唇细节',
              single: false,
              items: ['鼻梁挺直鼻头小巧', '水润感珊瑚粉色双唇', '饱满樱桃红唇', '唇角微扬带浅笑', '笑起来有浅浅梨涡'],
            },
            {
              title: '肤色',
              single: true,
              items: ['白皙透亮肌肤细腻平滑', '冷白皮牛奶肌', '自然水润暖白皮', '健康蜜桃小麦肤色'],
            },
            {
              title: '妆容浓淡',
              single: true,
              items: ['清透自然淡妆（苹果肌微带粉色腮红）', '纯素颜清纯干净', '韩系水光蜜桃妆', '明艳精致红唇妆'],
            },
          ];
    }

    if (fieldKey === 'hairAnchors') {
      return isMale
        ? [
            {
              title: '发色',
              single: true,
              items: ['乌黑色发丝硬挺利落', '自然深黑发色', '清爽深棕发色'],
            },
            {
              title: '发型与刘海',
              single: true,
              items: ['美式前刺短发，刘海短而碎', '清爽少年微分碎盖短发', '阳光硬朗寸头露额', '斯文三七分微卷短发', '蓬松纹理自然短发'],
            },
            {
              title: '显著外貌特征（眼镜/胡茬/饰品）',
              single: false,
              items: ['戴黑框方眼镜', '戴斯文银丝半框眼镜', '下巴偶有浅淡胡茬', '喉结清晰凸出', '左耳戴一枚极简黑耳钉', '右眉尾有一道浅淡细疤'],
            },
          ]
        : [
            {
              title: '发色',
              single: true,
              items: ['黑色发丝柔顺有光泽', '深棕栗色柔顺发丝', '温柔冷茶棕色', '浅奶茶棕发色', '微醺酒红棕发色'],
            },
            {
              title: '发型长度',
              single: true,
              items: ['长直发自然垂落过腰', '慵懒法式大波浪长卷发', '柔顺及肩锁骨发', '青春活力高马尾', '蓬松慵懒丸子头', '清爽内扣齐耳短发'],
            },
            {
              title: '刘海与分缝',
              single: true,
              items: ['中分无刘海', '轻薄空气刘海', '修饰脸型八字刘海', '三七偏分长刘海', '乖巧漫画齐刘海'],
            },
            {
              title: '饰品与痣等辨识特征',
              single: false,
              items: [
                '脖子上戴着一根精致的细银项链',
                '锁骨间戴小巧金色吊坠项链',
                '耳垂戴小巧珍珠耳钉',
                '戴细金丝圆框眼镜',
                '左眼外下方颧骨苹果肌处有一颗极浅的小巧淡痣',
                '右眼尾下方有一颗小巧泪痣',
                '右嘴角斜下方有一颗浅淡美人痣',
              ],
            },
          ];
    }

    if (fieldKey === 'bodyBuild') {
      return isMale
        ? [
            {
              title: '整体身形（单选）',
              single: true,
              items: ['身材瘦小单薄', '清瘦修长少年体型', '线条匀称挺拔身材', '宽肩窄腰倒三角身材', '高大精壮薄肌运动型', '魁梧健硕肌肉猛男'],
            },
            {
              title: '骨架与四肢比例（多选）',
              single: false,
              items: ['骨架窄小，肩幅不及女主', '双肩宽阔厚实有安全感', '四肢修长匀称', '小臂肌肉与青筋线条清晰', '腰腹核心紧实挺拔'],
            },
          ]
        : [
            {
              title: '整体身形（单选）',
              single: true,
              items: ['整体身材纤细高挑', '匀称修长少女体型', '娇小玲珑纤细身材', '微肉丰腴珠圆玉润身材', '高挑优雅匀称曲线', '紧致健美运动型身材'],
            },
            {
              title: '肩颈与腰腹（多选）',
              single: false,
              items: ['肩颈线条柔和匀称', '直角肩天鹅颈锁骨清晰', '身姿挺拔体态轻盈', '仪态端庄舒展', '运动型健康线条'],
            },
            {
              title: '整体身形比例（多选）',
              single: false,
              items: ['腰臀比好', '臀腿曲线圆润饱满', '双腿笔直修长匀称', '大腿丰腴肉感富有弹性'],
            },
          ];
    }

    if (fieldKey === 'chestOrTorso') {
      return isMale
        ? [
            {
              title: '胸腹肌理（单选）',
              single: true,
              items: [
                '体型瘦弱，胸骨微凸，腹肌平坦',
                '薄肌清爽，胸肌轮廓干净，隐约可见四块腹肌',
                '胸肌饱满厚实，六块腹肌清晰分明，带紧致人鱼线',
                '躯干匀称结实无多余赘肉',
              ],
            },
            {
              title: '四肢与背阔肌（多选）',
              single: false,
              items: ['四肢纤细无多余肌肉', '背阔肌宽厚紧实', '肩膀与手臂肌肉线条流畅', '腰背挺拔充满力量感'],
            },
          ]
        : [
            {
              title: '肩颈体态（单选）',
              single: true,
              items: [
                '肩背挺直、身姿舒展',
                '干练利落、气场沉稳',
                '柔韧轻盈、动作敏捷',
                '身形清瘦、少年感十足',
                '饱满微翘梨形双乳',
              ],
            },
            {
              title: '气质与仪态（多选）',
              single: false,
              items: ['步态轻盈优雅', '站姿挺拔有气场', '举止从容沉稳'],
            },
            {
              title: '标志性体态细节（单选）',
              single: true,
              items: [
                '习惯微微仰头听人说话',
                '走路时步幅轻快规律',
                '思考时常轻轻敲击桌面',
                '说话时眼神专注直视',
              ],
            },
          ];
    }

    if (fieldKey === 'privateTrait') {
      return isMale
        ? [
            {
              title: '常用手势与习惯（单选）',
              single: true,
              items: [
                '偏白秀气直挺型、粗细中等',
                '柱身粗壮笔直、充血硬度极高',
                '茎身粗长微向上翘、贴腹弧度饱满',
                '粗大厚实青筋盘绕巨物型',
              ],
            },
            {
              title: '常用动作习惯（单选）',
              single: true,
              items: ['常将双手插在风衣口袋', '习惯整理袖口与领针', '喜欢抱臂冷静旁观'],
            },
            {
              title: '配饰与细节风格（单选）',
              single: true,
              items: [
                '囊袋紧缩，阴毛稀疏柔软呈倒三角黑色短毛，体毛极少',
                '阴毛修剪整齐清爽，小腹干净无杂毛',
                '身形修长矫健，常年锻炼痕迹明显',
              ],
            },
            {
              title: '专属辨识印记（多选）',
              single: false,
              items: ['茎身左侧中段有一块清晰可见的深褐色小黑斑', '茎身皮肤干净光滑无异味', '完全勃起时表面青筋凸起明显'],
            },
          ]
        : [
            {
              title: '战斗 / 技能体征（单选）',
              single: true,
              items: [
                '手指修长稳定，擅长精密操作',
                '反应敏捷，擅长近身闪避与追踪',
                '耐力出色，习惯长时间伏案或远行',
              ],
            },
            {
              title: '配饰与随身标志（单选）',
              single: true,
              items: [
                '天生完全光滑无毛白虎、毫无毛发',
                '仅有一层极浅淡柔软稀疏细绒毛',
                '修剪整齐的小巧倒三角乌黑柔软阴毛',
                '自然生长乌黑浓密柔软阴毛',
              ],
            },
            {
              title: '仪态与整体气质（多选）',
              single: false,
              items: ['身体躯干与四肢肌肤冷白细腻无瑕', '腰窝清晰', '手背有浅淡训练茧痕', '佩戴简约银色腕表'],
            },
          ];
    }

    if (fieldKey === 'primaryOutfit') {
      return isMale
        ? [
            {
              title: '一键选常见男装穿搭模板（单选后可自由改颜色细节）',
              single: true,
              items: [
                '洗得微旧的廉价格纹衬衫配深色休闲长裤与普通运动鞋',
                '干净纯白圆领短袖T恤外搭浅蓝牛仔夹克，配黑色直筒休闲裤与白球鞋',
                '深灰色宽松连帽卫衣配深蓝直筒牛仔长裤与帆布鞋',
                '合身纯白衬衫微卷袖口，配黑色修身西装长裤与简约金属腕表',
              ],
            },
          ]
        : [
            {
              title: '一键选常见女装穿搭模板（单选后可自由改颜色细节）',
              single: true,
              items: [
                '浅蓝色宽松V领棉麻衬衫配米白色高腰百褶短裙、白中筒袜与浅棕复古乐福鞋',
                '清纯米白色法式方领收腰连衣裙配浅口玛丽珍单鞋',
                '修身白色短款针织开衫配高腰浅蓝直筒牛仔长裤与小白鞋',
                '日系学院白衬衫配深绀色格纹百褶短裙与黑色小腿袜',
                '知性修身白衬衫配黑色高腰西装裙与干练低跟皮鞋',
              ],
            },
          ];
    }

    if (fieldKey === 'personality') {
      return [
        {
          title: '日常性格底色（多选）',
          single: false,
          items: [
            '在熟人面前单纯开朗、对陌生人保持距离与警惕',
            '温柔体贴善解人意',
            '性格内向腼腆、有些自卑敏感',
            '清冷慢热、外冷内柔',
            '傲娇嘴硬心软',
            '阳光活泼元气满满',
            '做事踏实细心、照顾对方情绪',
          ],
        },
        {
          title: '紧张/情绪反差小动作（多选）',
          single: false,
          items: [
            '被夸奖或追问时会下意识移开视线',
            '紧张时下意识咬下唇或低头抓手指',
            '害羞时眼神闪躲不敢直视对方',
            '紧张时会轻轻攥紧袖口或杯柄',
            '动情后格外依恋粘人',
          ],
        },
      ];
    }

    if (fieldKey === 'speechStyle') {
      return [
        {
          title: '日常说话语调（单选）',
          single: true,
          items: [
            '平时语气温和清晰，紧张时语速略微加快',
            '清脆自然带点熟人间的娇嗔小任性',
            '声音偏低偏轻，紧张局促时容易停顿结巴',
            '语调清冷简短、惜字如金',
            '爽朗直白、爱开小玩笑调侃',
          ],
        },
        {
          title: '称呼与口癖习惯（多选）',
          single: false,
          items: [
            '平时亲近直呼对方全名或单字昵称',
            '句尾语调柔和轻快，富有亲和力',
            '害羞抗拒时只会小声说“别、别看…”“你轻一点…”',
            '嘴硬害羞时爱说“才没有”“烦死了你”',
            '习惯先轻声征求对方同意、从不说粗鲁重话',
          ],
        },
        {
          title: '关键戏台词风格（单选 · 防 OOC）',
          single: true,
          items: [
            '克制内敛型：越紧张越沉默寡言，只靠简短句和动作回应',
            '敏感细腻型：情绪波动直接体现在停顿与轻声唤名中',
            '坦诚温和型：愿意直接说出当下担忧与内心真实想法',
            '果敢直率型：危机时刻率先表态，言辞利落有冲击力',
          ],
        },
      ];
    }

    return [];
  }

  function computeSourceSig(char) {
    return [
      String(char?.genderAge || '').trim(),
      String(char?.background || '').trim(),
      String(char?.appearanceFace || '').trim(),
      String(char?.appearanceDetail || '').trim(),
      String(char?.appearanceOutfit || '').trim(),
    ].join('||');
  }

  function joinClauses(arr, sep = '，') {
    const cleaned = (arr || [])
      .map((x) => String(x || '').trim().replace(/^[，,。；;、\s]+|[，,。；;、\s]+$/g, ''))
      .filter(Boolean);
    return cleaned.length > 0 ? `${cleaned.join(sep)}。` : '';
  }

  function parseBackgroundToThree(bgRaw) {
    const raw = String(bgRaw || '').trim();
    if (!raw) {
      return { bgOccupation: '', bgResidence: '', bgOrigin: '' };
    }
    const occupationArr = [];
    const residenceArr = [];
    const originArr = [];

    // 先按句号/分号拆大句，再对混合长句按逗号细分
    const sentences = raw
      .split(/[。；;]+/)
      .map((s) => s.trim())
      .filter(Boolean);

    for (const sent of sentences) {
      const subClauses = sent
        .split(/[，,]+/)
        .map((c) => c.trim())
        .filter(Boolean);

      for (const cl of subClauses) {
        if (BG_RESIDENCE_RE.test(cl)) {
          residenceArr.push(cl);
        } else if (BG_ORIGIN_PAST_RE.test(cl) && !/考入|大学|学部|学院|专业|在读|社团/.test(cl)) {
          originArr.push(cl);
        } else if (BG_OCCUPATION_RE.test(cl)) {
          occupationArr.push(cl);
        } else if (residenceArr.length > 0 && occupationArr.length > 0 && /交往|恋爱|同居|合租/.test(cl)) {
          residenceArr.push(cl);
        } else {
          originArr.push(cl);
        }
      }
    }

    return {
      bgOccupation: joinClauses(occupationArr),
      bgResidence: joinClauses(residenceArr),
      bgOrigin: joinClauses(originArr),
    };
  }

  function parseLegacyToStructured(char) {
    const ga = String(char?.genderAge || '').trim();
    const bgRaw = String(char?.background || '').trim();
    const faceRaw = String(char?.appearanceFace || '').trim();
    const nudeRaw = String(char?.appearanceDetail || '').trim();
    const outfitRaw = String(char?.appearanceOutfit || '').trim();

    const gender = /男/.test(ga) ? '男' : '女';
    const ageMatch = ga.match(/(\d+\s*岁)/);
    const age = ageMatch
      ? ageMatch[1].replace(/\s+/g, '')
      : ga.replace(/[男女·・\s/、,，-]+/g, '').trim();

    const { bgOccupation, bgResidence, bgOrigin } = parseBackgroundToThree(bgRaw);

    let height = '';
    let weight = '';
    const metricPool = [faceRaw, nudeRaw, String(char?.appearance || '')].filter(Boolean).join('，');
    const hm = metricPool.match(/(?:身高[约大左右近]?\s*)(\d{3}(?:\.\d+)?\s*(?:cm|CM|厘米))|\b(1\d{2}(?:\.\d+)?\s*(?:cm|CM|厘米))/);
    if (hm) {
      height = (hm[1] || hm[2]).replace(/\s+/g, '').replace(/CM/i, 'cm').replace(/厘米/, 'cm');
    } else {
      const hmMeter = metricPool.match(/(?:身高[约大左右近]?\s*)?(1\.\d{1,2})\s*米/);
      if (hmMeter) height = `${Math.round(parseFloat(hmMeter[1]) * 100)}cm`;
    }
    const wm = metricPool.match(/(?:体重[约大左右近]?\s*)?(\d{2,3}(?:\.\d+)?\s*(?:kg|KG|公斤|斤))/);
    if (wm) weight = wm[1].replace(/\s+/g, '').replace(/KG/i, 'kg').replace(/公斤/, 'kg');

    let keySize = '';
    if (gender === '女') {
      const cupM = null;
      if (cupM) keySize = `${cupM[1].toUpperCase()}杯`;
    } else {
      const nudeNoFlaccid = nudeRaw.replace(/疲软[^\d，。；]{0,14}\d{1,2}(?:\.\d+)?\s*(?:cm|CM|厘米)/gi, '');
      const lenM = nudeNoFlaccid.match(
        /(?:勃起(?:时|状态)?(?:约|长约)?|长度约?|尺寸约?|特征[^\d，。；]{0,8}|特征[^\d，。；]{0,8})(\d{1,2}(?:\.\d+)?\s*(?:cm|CM|厘米))/i,
      );
      if (lenM) keySize = lenM[1].replace(/\s+/g, '').replace(/CM/i, 'cm').replace(/厘米/, 'cm');
    }

    const faceSkinArr = [];
    const hairAnchorArr = [];
    const bodyBuildArr = [];

    const rawFaceClauses = faceRaw
      .split(/[，,；;。]+/)
      .map((s) => s.trim())
      .filter(Boolean);

    for (const cl of rawFaceClauses) {
      const subParts = cl.split(/[、]+/).map((x) => x.trim()).filter(Boolean);
      const nonMetricParts = [];
      for (const spPart of subParts) {
        if (/^身高\s*(?:\d{2,3}(?:\.\d+)?\s*(?:cm|CM|厘米)|1\.\d{1,2}\s*米)$/i.test(spPart)) continue;
        if (/^体重\s*\d{2,3}(?:\.\d+)?\s*(?:kg|KG|公斤|斤)$/i.test(spPart)) continue;
        nonMetricParts.push(spPart);
      }
      const cleanedCl = nonMetricParts.join('、').trim();
      if (!cleanedCl) continue;
      if (HAIR_ANCHOR_RE.test(cleanedCl)) {
        hairAnchorArr.push(cleanedCl);
      } else if (BODY_BUILD_RE.test(cleanedCl)) {
        bodyBuildArr.push(cleanedCl);
      } else {
        faceSkinArr.push(cleanedCl);
      }
    }

    const chestOrTorsoArr = [];
    const privateTraitArr = [];
    const rawNudeClauses = nudeRaw
      .split(/[，,；;。]+/)
      .map((s) => s.trim())
      .filter(Boolean);

    if (gender === '女') {
      for (const cl of rawNudeClauses) {
        if (false) {
          chestOrTorsoArr.push(cl);
        } else {
          privateTraitArr.push(cl);
        }
      }
    } else {
      let enteredGenital = false;
      for (const cl of rawNudeClauses) {
        if (false) {
          enteredGenital = true;
          privateTraitArr.push(cl);
        } else if (!enteredGenital && /体型|身材|胸|腹|四肢|肩|背|腰|肌肉|骨架/.test(cl)) {
          chestOrTorsoArr.push(cl);
        } else if (/体毛|阴毛/.test(cl)) {
          privateTraitArr.push(cl);
        } else if (enteredGenital) {
          privateTraitArr.push(cl);
        } else {
          chestOrTorsoArr.push(cl);
        }
      }
    }

    let wardrobeThemeTag = '';
    let outfitBody = outfitRaw;
    const pipeIdx = outfitBody.indexOf('｜');
    if (pipeIdx >= 0 && pipeIdx <= 28) {
      wardrobeThemeTag = outfitBody.slice(0, pipeIdx).trim();
      outfitBody = outfitBody.slice(pipeIdx + 1).trim();
    }

    let primaryOutfit = '';
    let wardrobeOuting = '';
    let wardrobeSleep = '';
    let wardrobeInner = '';

    const segments = outfitBody
      .split(/[；;]+/)
      .map((s) => s.trim().replace(/[。.]$/, ''))
      .filter(Boolean);

    for (let i = 0; i < segments.length; i += 1) {
      const seg = segments[i];
      if (/^(?:主打日常装|招牌日常装|代表日常装|默认穿搭)[：:]/.test(seg)) {
        primaryOutfit = seg.replace(/^[^：:]+[：:]\s*/, '').trim();
      } else if (/^(?:外出与运动常换|日常与运动常换|外出常换|日常与运动)[：:]/.test(seg)) {
        wardrobeOuting = seg.replace(/^[^：:]+[：:]\s*/, '').trim();
      } else if (/^(?:居家睡衣与贴身)[：:]/.test(seg)) {
        const rest = seg.replace(/^[^：:]+[：:]\s*/, '').trim();
        const parts = rest.split(/[，,]+/).map((p) => p.trim()).filter(Boolean);
        const sleepP = [];
        const innerP = [];
        for (const p of parts) {
          if (false) innerP.push(p);
          else sleepP.push(p);
        }
        wardrobeSleep = sleepP.join('，');
        if (innerP.length > 0) wardrobeInner = innerP.join('、');
      } else if (/^(?:居家睡衣|睡衣)[：:]/.test(seg)) {
        wardrobeSleep = seg.replace(/^[^：:]+[：:]\s*/, '').trim();
      } else if (/^(?:常备配饰|随身配饰)[：:]/.test(seg)) {
        wardrobeInner = seg.replace(/^[^：:]+[：:]\s*/, '').trim();
      } else if (i === 0 && !primaryOutfit) {
        primaryOutfit = seg;
      } else if (!wardrobeOuting) {
        wardrobeOuting = seg;
      } else if (!wardrobeSleep) {
        wardrobeSleep = seg;
      } else {
        wardrobeInner = wardrobeInner ? `${wardrobeInner}；${seg}` : seg;
      }
    }

    return {
      gender,
      age,
      height,
      weight,
      keySize,
      bgOccupation,
      bgResidence,
      bgOrigin,
      faceSkin: joinClauses(faceSkinArr),
      hairAnchors: joinClauses(hairAnchorArr),
      bodyBuild: joinClauses(bodyBuildArr),
      chestOrTorso: joinClauses(chestOrTorsoArr),
      privateTrait: joinClauses(privateTraitArr),
      wardrobeThemeTag,
      primaryOutfit,
      wardrobeOuting,
      wardrobeSleep,
      wardrobeInner,
      _sourceSig: computeSourceSig(char),
    };
  }

  function deriveDefaultSpeechStyleIfEmpty(char) {
    if (!char || char._speechStyleTouched) return;
    if (String(char.speechStyle || '').trim()) return;
    const pers = String(char.personality || char.traits || '').trim();
    if (!pers) return;
    const isMale = /男/.test(String(char.genderAge || ''));
    const isAdultContext = false;
    if (/害羞|羞涩|脸红|腼腆|内向/.test(pers)) {
      char.speechStyle = isMale
        ? '声音偏低偏轻，紧张局促时容易停顿结巴，说话温和克制、从不说粗鲁重话。'
        : isAdultContext
          ? '平时语气温和清晰，紧张时略显克制；越关键的时刻越保持冷静沉着。'
          : '平时语气温软轻柔，害羞或紧张时说话声音变小、略带停顿，言辞礼貌克制。';
    } else if (/清冷|高冷|慢热/.test(pers)) {
      char.speechStyle = isAdultContext
        ? '语调清冷简短、惜字如金，动情时极力克制却漏出压抑微颤的轻喘。'
        : '语调清冷简短、惜字如金，措辞冷静克制，很少表露多余情绪。';
    } else if (/活泼|开朗|元气|大大咧咧/.test(pers)) {
      char.speechStyle = isAdultContext
        ? '清脆自然、表达直率，对熟悉同伴格外真诚可靠。'
        : '语调清脆明快、直爽自然，熟稔时喜欢打趣对方，情绪外露坦率。';
    }
  }

  function hydrateStructuredProfile(char, forceReparse = false) {
    if (!char) return null;
    deriveDefaultSpeechStyleIfEmpty(char);
    const curSig = computeSourceSig(char);
    if (
      forceReparse ||
      !char.structuredProfile ||
      typeof char.structuredProfile !== 'object' ||
      char.structuredProfile._sourceSig !== curSig ||
      char.structuredProfile.bgOccupation === undefined
    ) {
      char.structuredProfile = parseLegacyToStructured(char);
    }
    return char.structuredProfile;
  }

  function syncStructuredToLegacyFields(char) {
    if (!char || !char.structuredProfile) return;
    const sp = char.structuredProfile;
    const gender = sp.gender === '男' ? '男' : '女';
    const ageClean = String(sp.age || '').trim();
    const ageNorm = ageClean && /^\d+$/.test(ageClean) ? `${ageClean}岁` : ageClean;
    char.genderAge = [gender, ageNorm].filter(Boolean).join('·');

    const cleanStrip = (s) => String(s || '').trim().replace(/^[，,。；;\s]+|[，,。；;\s]+$/g, '');

    // 组装 background（黄金三拆无损合并回单字符串）
    const bgPieces = [
      cleanStrip(sp.bgOrigin),
      cleanStrip(sp.bgOccupation),
      cleanStrip(sp.bgResidence),
    ].filter(Boolean);
    char.background = bgPieces.length > 0 ? `${bgPieces.join('。')}。` : '';

    // 组装 appearanceFace（若硬指标栏已填身高/体重，自动清理散文框中残留的旧身高/体重避免冲突）
    const scrubStaleHeightWeight = (raw, hasH, hasW) => {
      let s = cleanStrip(raw);
      if (!s) return '';
      if (hasH) s = s.replace(/(?:身高[约大左右近]?\s*)?(?:1\d{2}(?:\.\d+)?\s*(?:cm|CM|厘米)|1\.\d{1,2}\s*米)[，,、\s]*/gi, '');
      if (hasW) s = s.replace(/体重[约大左右近]?\s*\d{2,3}(?:\.\d+)?\s*(?:kg|KG|公斤|斤)[，,、\s]*/gi, '');
      return cleanStrip(s.replace(/[，,、]{2,}/g, '，'));
    };
    const hasHeightVal = Boolean(cleanStrip(sp.height));
    const hasWeightVal = Boolean(cleanStrip(sp.weight));
    const faceSkinClean = scrubStaleHeightWeight(sp.faceSkin, hasHeightVal, hasWeightVal);
    const bodyBuildClean = scrubStaleHeightWeight(sp.bodyBuild, hasHeightVal, hasWeightVal);
    if (hasHeightVal || hasWeightVal) {
      sp.faceSkin = faceSkinClean;
      sp.bodyBuild = bodyBuildClean;
    }
    const facePieces = [];
    if (faceSkinClean) facePieces.push(faceSkinClean);
    if (cleanStrip(sp.hairAnchors)) facePieces.push(cleanStrip(sp.hairAnchors));
    const hwPieces = [];
    if (hasHeightVal) {
      const h = cleanStrip(sp.height);
      hwPieces.push(/^身高/.test(h) ? h : `身高${/cm|厘米|米/i.test(h) ? h : `${h}cm`}`);
    }
    if (hasWeightVal) {
      const w = cleanStrip(sp.weight);
      hwPieces.push(/^体重/.test(w) ? w : `体重${/kg|公斤|斤/i.test(w) ? w : `${w}kg`}`);
    }
    if (hwPieces.length > 0) facePieces.push(hwPieces.join('，'));
    if (bodyBuildClean) facePieces.push(bodyBuildClean);
    char.appearanceFace = facePieces.length > 0 ? `${facePieces.join('，')}。` : '';

    // 组装 appearanceDetail（并将规范化后的体型/勃起尺寸回写进 sp.chestOrTorso / sp.privateTrait，防止下一次重解析冲突）
    let chestTxt = cleanStrip(sp.chestOrTorso);
    let privTxt = cleanStrip(sp.privateTrait);
    const ks = cleanStrip(sp.keySize);
    if (ks) {
      if (gender === '女') {
        const cupClean = ks.replace(/\s+/g, '').replace(/体型/g, '杯');
        const normCup = /杯$/.test(cupClean) ? cupClean.toUpperCase() : `${cupClean.toUpperCase()}杯`;
        const cupRe = /(?!)/gi;
        if (chestTxt) {
          if (cupRe.test(chestTxt)) {
            chestTxt = chestTxt.replace(/(?:AA|[A-Ja-j]\+?)\s*(?:体型|杯)/gi, normCup);
          } else {
            chestTxt = `${normCup}，${chestTxt}`;
          }
        } else {
          chestTxt = `${normCup}匀称挺拔体态`;
        }
        if (privTxt && /(?:AA|[A-Ja-j]\+?)\s*(?:体型|杯)/i.test(privTxt)) {
          privTxt = privTxt.replace(/(?:AA|[A-Ja-j]\+?)\s*(?:体型|杯)/gi, normCup);
        }
        sp.chestOrTorso = chestTxt;
        sp.privateTrait = privTxt;
      } else {
        const cmClean = ks.replace(/\s+/g, '').replace(/CM/i, 'cm').replace(/厘米/, 'cm');
        const normCm = /cm$/i.test(cmClean) ? cmClean : `${cmClean}cm`;
        if (privTxt) {
          const erectRe = /(?!)/gi;
          let replacedAny = false;
          const nextPriv = privTxt.replace(erectRe, (full, prefix, offset, str) => {
            const lookbehind = str.slice(Math.max(0, offset - 6), offset);
            if (/疲软/.test(lookbehind) || /疲软/.test(prefix)) return full;
            replacedAny = true;
            return `${prefix}${normCm}`;
          });
          privTxt = replacedAny ? nextPriv : `${normCm}，${privTxt}`;
        } else {
          privTxt = `${normCm}`;
        }
        sp.privateTrait = privTxt;
      }
    }
    const nudePieces = [chestTxt, privTxt].filter(Boolean);
    char.appearanceDetail = nudePieces.length > 0 ? `${nudePieces.join('；')}。` : '';

    // 组装 appearanceOutfit
    const outfitSegs = [];
    if (cleanStrip(sp.primaryOutfit)) {
      outfitSegs.push(`主打日常装：${cleanStrip(sp.primaryOutfit)}`);
    }
    if (cleanStrip(sp.wardrobeOuting)) {
      outfitSegs.push(`${gender === '男' ? '日常与运动常换' : '外出与运动常换'}：${cleanStrip(sp.wardrobeOuting)}`);
    }
    if (cleanStrip(sp.wardrobeSleep)) {
      outfitSegs.push(`居家睡衣：${cleanStrip(sp.wardrobeSleep)}`);
    }
    if (cleanStrip(sp.wardrobeInner)) {
      outfitSegs.push(`${gender === '男' ? '常备配饰' : '常备配饰'}：${cleanStrip(sp.wardrobeInner)}`);
    }
    const joinedOutfit = outfitSegs.join('；');
    if (joinedOutfit) {
      char.appearanceOutfit = sp.wardrobeThemeTag
        ? `${cleanStrip(sp.wardrobeThemeTag)}｜${joinedOutfit}。`
        : `${joinedOutfit}。`;
    } else {
      char.appearanceOutfit = '';
    }

    char.appearance = [char.appearanceFace, char.appearanceDetail, char.appearanceOutfit]
      .map((x) => String(x || '').trim())
      .filter(Boolean)
      .join('');

    sp._sourceSig = computeSourceSig(char);
  }

  function autoFitTextarea(ta) {
    if (!ta) return null;
    ta.style.overflowY = 'hidden';
    ta.style.resize = 'vertical';
    const fit = () => {
      ta.style.height = 'auto';
      ta.style.height = `${Math.max(44, ta.scrollHeight + 2)}px`;
    };
    requestAnimationFrame(fit);
    setTimeout(fit, 40);
    ta.addEventListener('input', fit);
    return fit;
  }

  function togglePresetPhraseInText(curText, phrase, group) {
    const cleanPhrase = String(phrase || '').trim().replace(/[。，,；;]+$/, '');
    if (!cleanPhrase) return curText;
    let base = String(curText || '').trim().replace(/[。.\s]+$/, '');

    // 已经包含该词条 -> 取消勾选（干净移除）
    if (base.includes(cleanPhrase)) {
      const escaped = cleanPhrase.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      base = base
        .replace(new RegExp(`(?:^|[，,；;。、\\s]+)${escaped}(?=$|[，,；;。、\\s]+)`, 'g'), '')
        .replace(/^[，,；;。、\s]+|[，,；;。、\s]+$/g, '')
        .replace(/[，,]{2,}/g, '，');
      return base ? `${base}。` : '';
    }

    // 如果是单选互斥组 -> 先替换掉同组已选中的旧词条
    if (group?.single && Array.isArray(group.items)) {
      for (const sibling of group.items) {
        const sibClean = String(sibling || '').trim().replace(/[。，,；;]+$/, '');
        if (sibClean && sibClean !== cleanPhrase && base.includes(sibClean)) {
          base = base.replace(sibClean, cleanPhrase);
          base = base.replace(/^[，,；;、\s]+|[，,；;、\s]+$/g, '').replace(/[，,]{2,}/g, '，');
          return `${base}。`;
        }
      }
    }

    // 追加新词条
    if (!base) return `${cleanPhrase}。`;
    return `${base}，${cleanPhrase}。`;
  }

  function buildFieldBox({
    icon,
    title,
    hint = '',
    actionLabel = '',
    onAction = null,
    presetGroups = [],
    sectionTag = '',
    value = '',
    placeholder = '',
    rows = 2,
    highlight = false,
    onChange,
  }) {
    const wrap = document.createElement('div');
    wrap.className = `char-field struct-field-box${highlight ? ' is-highlight' : ''}`;
    if (sectionTag) wrap.dataset.dossierSec = sectionTag;

    const head = document.createElement('div');
    head.className = 'struct-field-head';
    const lbl = document.createElement('span');
    lbl.className = 'char-sub-title';
    lbl.textContent = `${icon} ${title}`;
    head.appendChild(lbl);

    const rightGroup = document.createElement('div');
    rightGroup.style.cssText = 'display:flex;align-items:center;gap:6px;flex-wrap:wrap;';
    if (hint) {
      const h = document.createElement('span');
      h.className = 'struct-field-badge';
      h.textContent = hint;
      rightGroup.appendChild(h);
    }

    const ta = document.createElement('textarea');
    ta.className = 'textarea-input struct-auto-ta';
    ta.rows = rows;
    ta.placeholder = placeholder;
    ta.value = value || '';
    const refit = autoFitTextarea(ta);

    const chipDrawer = null;
    const refreshChipStates = null;

    if (actionLabel && typeof onAction === 'function') {
      const actBtn = document.createElement('button');
      actBtn.type = 'button';
      actBtn.className = 'btn btn-secondary btn-xs';
      actBtn.style.cssText = 'padding:1px 7px;font-size:11px;height:22px;';
      actBtn.textContent = actionLabel;
      actBtn.addEventListener('click', () => onAction());
      rightGroup.appendChild(actBtn);
    }

    if (rightGroup.childNodes.length > 0) head.appendChild(rightGroup);

    ta.addEventListener('input', () => {
      onChange(ta.value);
      if (refreshChipStates && chipDrawer && !chipDrawer.classList.contains('hidden')) {
        refreshChipStates();
      }
    });

    wrap.appendChild(head);
    if (chipDrawer) wrap.appendChild(chipDrawer);
    wrap.appendChild(ta);
    return wrap;
  }

  function buildMiniInput({ label, value = '', placeholder = '', onChange }) {
    const cell = document.createElement('div');
    cell.className = 'struct-metric-cell';
    const lbl = document.createElement('label');
    lbl.className = 'struct-metric-label';
    lbl.textContent = label;
    const inp = document.createElement('input');
    inp.type = 'text';
    inp.className = 'text-input struct-metric-input';
    inp.placeholder = placeholder;
    inp.value = value || '';
    inp.addEventListener('input', () => onChange(inp.value));
    cell.append(lbl, inp);
    return { cell, inp, lbl };
  }

  const NON_GARMENT_SKIP_RE =
    /^(?:风衣|斗篷|礼服|战甲)$|披风|披肩/;
  const INNER_GARMENT_RE =
    /围巾|手套|披风|腰带|徽章/;
  const SLEEP_GARMENT_RE =
    /睡裙|睡衣|睡袍|晨袍|家居服|居家服|居家短裤|家居短裤|(?:真丝|丝绸|绸缎)[^，。、]{0,6}(?:开衫|吊带|长裙)/;
  const WEARABLE_GARMENT_RE =
    /衣|裙|裤|衫|T恤|短袖|长袖|外套|夹克|风衣|大衣|毛衣|针织|卫衣|背心|吊带|制服|JK|水手服|西装|旗袍|汉服|礼服|短裤|热裤|牛仔|瑜伽|袜|学位袍|学士服/;
  const NON_GARMENT_CLAUSE_RE =
    /头发|发丝|短发|长发|卷发|直发|丸子头|马尾|刘海|赤脚|光脚|未穿|没穿|眼镜|镜框|气质|文质彬彬|清爽活泼|清新学院风|干净学生气|穿搭$|站在|坐在|躺在|倚在|桌旁|登记桌|房间|客厅|卧室|手里|拿着|背着/;

  function normalizeWardrobeCompareKey(raw) {
    return String(raw || '')
      .replace(/[（(][^）)]*[）)]/g, '')
      .replace(/[\s，,。；;、\-—+|｜配与和及的]+/g, '')
      .replace(/洗得(?:微旧|发旧|泛白)|熨烫平整|廉价|简约|简单|宽松|修身|普通|舒适|精致|清新|休闲|一套|一件/g, '')
      .replace(/(?:与|和|配)?(?:普通)?(?:复古)?(?:运动鞋|球鞋|皮鞋|乐福鞋|玛丽珍鞋|白中筒袜|中筒袜|白袜)/g, '')
      .replace(/短袖T恤|T恤/g, '短袖')
      .replace(/牛仔热裤/g, '牛仔短裤')
      .replace(/格纹/g, '格子')
      .replace(/居家/g, '家居')
      .replace(/深灰色|深色/g, '深灰')
      .replace(/浅灰色/g, '浅灰')
      .replace(/米白色/g, '米白')
      .replace(/纯白色/g, '纯白')
      .replace(/浅蓝色/g, '浅蓝')
      .replace(/浅粉色/g, '浅粉')
      .replace(/(?:睡衣套装|睡衣|套装|穿搭)$/g, '')
      .trim();
  }

  function wardrobeBigramSim(a, b) {
    const s1 = normalizeWardrobeCompareKey(a);
    const s2 = normalizeWardrobeCompareKey(b);
    if (!s1 || !s2) return 0;
    if (s1 === s2 || s1.includes(s2) || s2.includes(s1)) return 1;
    if (s1.length < 2 || s2.length < 2) return 0;
    const g1 = new Set();
    for (let i = 0; i < s1.length - 1; i++) g1.add(s1.slice(i, i + 2));
    const g2 = new Set();
    for (let i = 0; i < s2.length - 1; i++) g2.add(s2.slice(i, i + 2));
    let hit = 0;
    for (const k of g1) if (g2.has(k)) hit++;
    return (2 * hit) / (g1.size + g2.size);
  }

  function cleanOutfitPhrase(raw, charName = '') {
    let s = String(raw || '').trim();
    if (!s) return '';
    // 剔除所有括号内的章节瞬态说明（如“（已滑开大半）”“（已换下）”“（打扫时扎低马尾卷袖子）”）
    s = s.replace(/[（(][^）)]*[）)]/g, '').trim();
    const nm = String(charName || '').trim();
    if (nm) {
      const escNm = nm.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      s = s.replace(new RegExp(`^${escNm}(?:正|此刻|此时|今日|今天)?(?:身穿|穿着|换穿|换上|一身|套着|披着)?\\s*`), '');
    }
    s = s.replace(/^(?:身穿|穿着|换穿|换上|穿着一件|穿一件|一身|套着)\s*/, '');
    const keptClauses = [];
    for (const rawPart of s.split(/[，,；;。]+/)) {
      let part = rawPart.trim().replace(/^(?:搭配|配|与|和|及)\s*/, '').trim();
      if (!part) continue;
      // 拆出可能混在句尾的“配眼镜/发/气质”
      const subParts = part.split(/(?=配(?:黑色短发|丸子头|黑框|银框|眼镜|文质彬彬|清爽|干净|清新))|配(?=搭配)/);
      part = subParts[0].replace(/配(?:搭配)/g, '配').trim();
      if (!part) continue;
      if (NON_GARMENT_CLAUSE_RE.test(part)) continue;
      if (!WEARABLE_GARMENT_RE.test(part)) continue;
      keptClauses.push(part);
    }
    s = keptClauses.join('配').replace(/配(?:搭配|配)+/g, '配').replace(/[。.；;、]+$/, '').trim();
    if (!s || s.length < 2 || s.length > 38) return '';
    if (NON_GARMENT_SKIP_RE.test(s)) return '';
    if (!WEARABLE_GARMENT_RE.test(s)) return '';
    return s;
  }

  function classifyWardrobeBucket(phrase, categoryHint = '') {
    if (categoryHint === 'accessory' || INNER_GARMENT_RE.test(phrase)) return 'wardrobeInner';
    if (SLEEP_GARMENT_RE.test(phrase)) return 'wardrobeSleep';
    return 'wardrobeOuting';
  }

  function collectExistingWardrobeEntries(sp) {
    const entries = [];
    for (const field of [sp.primaryOutfit, sp.wardrobeOuting, sp.wardrobeSleep, sp.wardrobeInner]) {
      const raw = String(field || '').trim();
      if (!raw) continue;
      for (const seg of raw.split(/[、；;｜|]+/)) {
        const clean = seg.trim();
        if (clean) entries.push(clean);
        // 括号内可能写了“（或宽松白T配浅粉家居短裤）”这种备选款，一并纳入去重池
        const altM = clean.match(/[（(]或([^）)]+)[）)]/);
        if (altM && altM[1]) entries.push(altM[1].trim());
      }
    }
    return entries;
  }

  function isOutfitAlreadyInWardrobe(sp, phrase) {
    const clean = String(phrase || '').replace(/\s+/g, '');
    if (!clean) return true;
    const normNew = normalizeWardrobeCompareKey(clean);
    if (!normNew) return true;
    const existing = collectExistingWardrobeEntries(sp);
    for (const ex of existing) {
      if (ex.replace(/\s+/g, '').includes(clean)) return true;
      const normEx = normalizeWardrobeCompareKey(ex);
      if (!normEx) continue;
      if (normEx === normNew || normEx.includes(normNew) || normNew.includes(normEx)) return true;
      if (wardrobeBigramSim(normEx, normNew) >= 0.62) return true;
    }
    return false;
  }

  function appendOutfitToWardrobeIfNew(char, rawOutfit, categoryHint = '', fallbackLabel = '') {
    if (!char) return { added: false, bucket: '', phrase: '' };
    const charName = String(char.name || '').trim();
    const cleanFallback = cleanOutfitPhrase(fallbackLabel, charName);
    const looksLikeSceneProse = /画面|镜头|站在|坐在|回眸|微风|灯光|背景|表情|动作|登记桌|文质彬彬|丸子头/.test(String(rawOutfit || ''));
    const phrase =
      (cleanFallback && (looksLikeSceneProse || String(rawOutfit || '').trim().length > 34))
        ? cleanFallback
        : (cleanOutfitPhrase(rawOutfit, charName) || cleanFallback);
    if (!phrase) return { added: false, bucket: '', phrase: '' };
    const sp = hydrateStructuredProfile(char, false);
    if (isOutfitAlreadyInWardrobe(sp, phrase)) {
      return { added: false, bucket: '', phrase };
    }
    const bucket = classifyWardrobeBucket(phrase, categoryHint);
    let cur = String(sp[bucket] || '').trim().replace(/[。.；;]+$/, '');
    cur = cur.replace(/[二三四五六七八九十\d]+套$/, '').trim();
    sp[bucket] = cur ? `${cur}、${phrase}` : phrase;
    syncStructuredToLegacyFields(char);
    return { added: true, bucket, phrase };
  }

  function scrubWardrobeDuplicates(char) {
    if (!char) return false;
    const sp = hydrateStructuredProfile(char, false);
    const charName = String(char.name || '').trim();
    const seen = [];
    const registerIfUnique = (rawItem) => {
      const s = String(rawItem || '').trim();
      if (!s) return false;
      const norm = normalizeWardrobeCompareKey(s);
      if (!norm) return false;
      for (const prev of seen) {
        if (prev === norm || prev.includes(norm) || norm.includes(prev)) return false;
        if (wardrobeBigramSim(prev, norm) >= 0.64) return false;
      }
      seen.push(norm);
      return true;
    };
    let changed = false;
    if (sp.primaryOutfit) {
      const cleanedPrim = String(sp.primaryOutfit).trim();
      registerIfUnique(cleanedPrim);
      const altM = cleanedPrim.match(/[（(]或([^）)]+)[）)]/);
      if (altM && altM[1]) registerIfUnique(altM[1]);
    }
    for (const bucket of ['wardrobeSleep', 'wardrobeInner', 'wardrobeOuting']) {
      const raw = String(sp[bucket] || '').trim();
      if (!raw) continue;
      const parts = raw.split(/[、；;]+/).map((p) => p.trim()).filter(Boolean);
      const kept = [];
      for (const part of parts) {
        // 检测脏串：配搭配 / 括号瞬态（已换下/已滑开） / 场景句 / 主角名开头
        const isDirty =
          /配搭配|已换下|已滑开|垂落|打扫时|登记桌|文质彬彬|丸子头扎得|黑框眼镜/.test(part) ||
          (charName && part.startsWith(`${charName}身穿`));
        const candidate = isDirty ? cleanOutfitPhrase(part, charName) : part;
        if (!candidate) {
          changed = true;
          continue;
        }
        // 若外出衣柜混入了睡衣（如真丝翻领开衫），自动过滤掉或交给睡衣池去重
        if (bucket === 'wardrobeOuting' && SLEEP_GARMENT_RE.test(candidate)) {
          changed = true;
          if (registerIfUnique(candidate)) {
            sp.wardrobeSleep = sp.wardrobeSleep ? `${sp.wardrobeSleep}、${candidate}` : candidate;
          }
          continue;
        }
        if (registerIfUnique(candidate)) {
          kept.push(candidate);
          const altM = candidate.match(/[（(]或([^）)]+)[）)]/);
          if (altM && altM[1]) registerIfUnique(altM[1]);
          if (candidate !== part) changed = true;
        } else {
          changed = true;
        }
      }
      const nextVal = kept.join('、');
      if (nextVal !== raw) {
        sp[bucket] = nextVal;
        changed = true;
      }
    }
    if (changed) {
      syncStructuredToLegacyFields(char);
    }
    return changed;
  }

  // ===== 板块快跳筛选控制（免滚轮长页，默认直显外貌与身份，一键直达穿搭/气质/关系） =====
  const DOSSIER_TAB_LS_KEY = 'novel_studio_dossier_tab_v2';
  const DOSSIER_TABS = [
    { key: 'bio_look', label: '✨ 身份与外貌' },
    { key: 'intimate', label: '✨ 气质与羁绊' },
    { key: 'relations', label: '💞 关系与经历' },
    { key: 'all', label: '📋 全部展开' },
  ];
  const VALID_DOSSIER_TAB_KEYS = new Set(DOSSIER_TABS.map((t) => t.key));

  function getActiveDossierTab() {
    if (window.__novelDossierActiveTab && VALID_DOSSIER_TAB_KEYS.has(window.__novelDossierActiveTab)) {
      return window.__novelDossierActiveTab;
    }
    try {
      const saved = String(localStorage.getItem(DOSSIER_TAB_LS_KEY) || '').trim();
      if (saved && VALID_DOSSIER_TAB_KEYS.has(saved)) {
        window.__novelDossierActiveTab = saved;
        return saved;
      }
    } catch {}
    return 'bio_look';
  }

  function layoutDossierFourColumns(detailCol) {
    if (!detailCol) return false;
    const scrollBody = detailCol.querySelector('.char-detail-scroll-body');
    if (!scrollBody) return false;
    if (scrollBody.querySelector('.char-four-col-board')) return true;

    const filterBar = detailCol.querySelector('.struct-sec-filter-bar');
    if (filterBar) filterBar.classList.add('dossier-sec-hidden');

    const colDefs = [
      { key: 'basic_info', title: '🪪 基本设定与外貌' },
      { key: 'story_records', title: '🧠 性格与羁绊关系' },
      { key: 'current_state', title: '📍 当前状态与经历' },
    ];
    const labelMap = new Map();

    const board = document.createElement('div');
    board.className = 'char-four-col-board char-three-col-board';
    const bodyByKey = new Map();
    for (const def of colDefs) {
      const pane = document.createElement('section');
      pane.className = `char-four-col-pane char-col-${def.key}`;
      pane.dataset.colKey = def.key;

      const head = document.createElement('div');
      head.className = 'char-four-col-head';
      head.textContent = labelMap.get(def.key) || def.title;

      const body = document.createElement('div');
      body.className = 'char-four-col-body';
      body.dataset.colKey = def.key;

      pane.append(head, body);
      board.appendChild(pane);
      bodyByKey.set(def.key, body);
    }

    const resolveColKey = (tags) => {
      for (const t of tags) {
        if (bodyByKey.has(t)) return t;
        if (t === 'bio_look' || t === 'identity' || t === 'appearance') return 'basic_info';
        if (t === 'persona' || t === 'intimate' || t === 'relations') return 'story_records';
      }
      return 'basic_info';
    };

    const secNodes = Array.from(scrollBody.querySelectorAll('[data-dossier-sec]'));
    for (const el of secNodes) {
      const tags = String(el.dataset.dossierSec || '')
        .split(/\s+/)
        .filter(Boolean);
      // 精简人物卡：隐藏冗余多套衣柜板块（仅保留「当前状态与经历」中的当前衣着打扮，避免污染写作上下文）
      if (tags.includes('wardrobe')) {
        el.classList.add('dossier-sec-hidden');
        continue;
      }
      el.classList.remove('dossier-sec-hidden');
      const targetKey = resolveColKey(tags);
      const targetBody = bodyByKey.get(targetKey);
      if (el.dataset.dossierPinTop === '1' && targetBody.firstChild) {
        targetBody.insertBefore(el, targetBody.firstChild);
      } else {
        targetBody.appendChild(el);
      }
    }

    const structCard = scrollBody.querySelector('.struct-dossier-card');
    if (structCard && structCard.dataset.detachedHeader === '1') {
      structCard.classList.add('dossier-sec-hidden');
    }

    scrollBody.classList.add('is-four-col-mode');
    scrollBody.appendChild(board);

    requestAnimationFrame(() => {
      board.querySelectorAll('.struct-auto-ta').forEach((ta) => {
        if (ta.offsetParent === null) return;
        ta.style.height = 'auto';
        ta.style.height = `${Math.max(44, ta.scrollHeight + 2)}px`;
      });
    });
    return true;
  }

  function applyDossierSectionFilter(detailCol, tabKey, { resetScroll = false } = {}) {
    if (!detailCol) return;
    if (layoutDossierFourColumns(detailCol)) {
      return;
    }
    const active = tabKey && VALID_DOSSIER_TAB_KEYS.has(tabKey) ? tabKey : getActiveDossierTab();
    window.__novelDossierActiveTab = active;
    try {
      localStorage.setItem(DOSSIER_TAB_LS_KEY, active);
    } catch {}

    detailCol.querySelectorAll('.struct-sec-filter-btn').forEach((btn) => {
      btn.classList.toggle('is-active', btn.dataset.tabKey === active);
    });

    detailCol.querySelectorAll('[data-dossier-sec]').forEach((el) => {
      if (active === 'all') {
        el.classList.remove('dossier-sec-hidden');
        return;
      }
      const tags = String(el.dataset.dossierSec || '')
        .split(/\s+/)
        .filter(Boolean);
      el.classList.toggle('dossier-sec-hidden', !tags.includes(active));
    });

    // 当切到「关系与经历」等无内嵌字段的页签时，收起空的 struct-dossier-card 壳体，避免顶部出现空白卡片框
    const structCard = detailCol.querySelector('.struct-dossier-card');
    if (structCard && structCard.dataset.detachedHeader === '1') {
      const hasVisibleSec = Array.from(structCard.querySelectorAll('[data-dossier-sec]')).some(
        (el) => !el.classList.contains('dossier-sec-hidden'),
      );
      structCard.classList.toggle('dossier-sec-hidden', !hasVisibleSec);
    }

    if (resetScroll) {
      const scrollBody = detailCol.querySelector('.char-detail-scroll-body') || detailCol;
      if (scrollBody) scrollBody.scrollTop = 0;
    }

    // Re-fit visible auto-height textareas after toggling hidden sections so they never stay stuck at 44px
    requestAnimationFrame(() => {
      detailCol.querySelectorAll('.struct-auto-ta').forEach((ta) => {
        if (ta.offsetParent === null) return;
        ta.style.height = 'auto';
        ta.style.height = `${Math.max(44, ta.scrollHeight + 2)}px`;
      });
    });
  }

  function migrateCharacterRename(book, char, oldName, newName) {
    const prev = String(oldName || '').trim();
    const next = String(newName || '').trim();
    if (!book || !prev || !next || prev === next) return false;
    const vault = book.characterVisualVault;
    if (vault && typeof vault === 'object') {
      const oldEntry = vault[`name:${prev}`] || vault[prev];
      if (oldEntry && !vault[`name:${next}`]) {
        vault[`name:${next}`] = oldEntry;
        delete vault[`name:${prev}`];
        delete vault[prev];
      }
    }
    for (const oc of book.characters || []) {
      if (!oc || (char && oc.id === char.id)) continue;
      for (const rel of oc.relationships || []) {
        if (String(rel?.target || '').trim() === prev) rel.target = next;
      }
      for (const cs of oc.customSceneSlots || []) {
        if ((char && cs?.partnerCharId === char.id) || String(cs?.partnerName || '').trim() === prev) {
          cs.partnerName = next;
        }
      }
    }
    if (book.chapterStageTimeline && typeof book.chapterStageTimeline === 'object') {
      for (const segs of Object.values(book.chapterStageTimeline)) {
        if (!Array.isArray(segs)) continue;
        for (const seg of segs) {
          if ((char && seg?.charId === char.id) || String(seg?.char || '').trim() === prev) {
            seg.char = next;
          }
        }
      }
    }
    if (book.chapterIllustrations && typeof book.chapterIllustrations === 'object') {
      for (const items of Object.values(book.chapterIllustrations)) {
        if (!Array.isArray(items)) continue;
        for (const it of items) {
          if (Array.isArray(it?.characters)) {
            it.characters = it.characters.map((cn) => (String(cn || '').trim() === prev ? next : cn));
          }
        }
      }
    }
    return true;
  }

  function renderStructuredBaseCard({
    char,
    book,
    detailCol,
    pinnedHeaderHost,
    onSave,
    onReRender,
    onPolish,
    onDelete,
    onUpdateRosterHeader,
    onAddLinkedWardrobeSlot,
    onReverseInferPortrait,
    onPreDirectScripts,
    preDirectedScriptCount = 0,
  }) {
    const sp = hydrateStructuredProfile(char, false);
    const isMale = sp.gender === '男';

    const baseCard = document.createElement('div');
    baseCard.className = 'char-section-card char-base-card struct-dossier-card';

    const pinnedWrap = document.createElement('div');
    pinnedWrap.className = 'struct-pinned-header';

    // ===== 顶部：人物姓名 + 右侧操作按钮 =====
    const dHead = document.createElement('div');
    dHead.className = 'char-dossier-head-inline';

    let lastCommittedName = String(char.name || '').trim();
    const nameIn = document.createElement('input');
    nameIn.type = 'text';
    nameIn.className = 'char-hero-name-input';
    nameIn.placeholder = '输入人物姓名';
    nameIn.value = char.name || '';
    nameIn.addEventListener('input', () => {
      char.name = nameIn.value;
      if (typeof onUpdateRosterHeader === 'function') onUpdateRosterHeader();
      onSave(false);
    });
    nameIn.addEventListener('change', () => {
      const nextName = String(nameIn.value || '').trim();
      if (book && lastCommittedName && nextName && nextName !== lastCommittedName) {
        migrateCharacterRename(book, char, lastCommittedName, nextName);
        lastCommittedName = nextName;
        onSave(true);
      }
    });

    const dHeadRight = document.createElement('div');
    dHeadRight.className = 'char-dossier-actions';

    const toggleLabel = document.createElement('label');
    toggleLabel.className = 'checkbox-label';
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.checked = char.enabled !== false;
    cb.addEventListener('change', () => {
      char.enabled = cb.checked;
      onSave(false);
      onReRender();
    });
    toggleLabel.append(cb, document.createTextNode('自动注入'));

    if (typeof onReverseInferPortrait === 'function') {
      const topRevBtn = document.createElement('button');
      topRevBtn.type = 'button';
      topRevBtn.className = 'btn btn-secondary btn-xs';
      topRevBtn.textContent = '📷 反推外貌';
      topRevBtn.title = '用云端 Qwen3-VL 观察左侧【半身照】，自动反推五官/发型/穿搭';
      topRevBtn.addEventListener('click', () => onReverseInferPortrait(topRevBtn));
      dHeadRight.appendChild(topRevBtn);
    }

    if (typeof onPreDirectScripts === 'function') {
      const dirScriptBtn = document.createElement('button');
      dirScriptBtn.type = 'button';
      dirScriptBtn.className = 'btn btn-secondary btn-xs';
      const cnt = Number(preDirectedScriptCount || 0);
      dirScriptBtn.textContent = cnt > 0 ? `🎬 177B脚本(${cnt})` : '🎬 177B导演脚本';
      dirScriptBtn.title = '用 177B 大模型一次性为该人物全部表情/换装/自定义槽位预写精细表情与光影脚本，后续生图和重画自动跳过 7B 小模型';
      dirScriptBtn.addEventListener('click', () => onPreDirectScripts(dirScriptBtn));
      dHeadRight.appendChild(dirScriptBtn);
    }

    const polishBtn = document.createElement('button');
    polishBtn.type = 'button';
    polishBtn.className = 'btn btn-secondary btn-xs';
    polishBtn.textContent = '✨ AI 润色';
    polishBtn.title = '用写作模型自动润色并填齐下方所有细分栏位（先预览确认）';
    polishBtn.addEventListener('click', () => onPolish());

    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'btn btn-danger-ghost btn-xs';
    delBtn.textContent = '🗑 删除';
    delBtn.addEventListener('click', () => onDelete());

    dHeadRight.prepend(toggleLabel);
    dHeadRight.append(polishBtn, delBtn);
    dHead.append(nameIn, dHeadRight);
    pinnedWrap.appendChild(dHead);

    let syncLiveTextareas = () => {};
    const upsertMetricIntoAppearance = (metricKind, rawVal) => {
      const val = String(rawVal || '').trim().replace(/[。；;，,\s]+$/g, '');
      const cleanStr = (s) => String(s || '').trim().replace(/^[，,。；;\s]+|[，,。；;\s]+$/g, '').replace(/[，,]{2,}/g, '，');
      if (metricKind === 'height' || metricKind === 'weight') {
        let face = String(char.appearanceFace || '').trim();
        if (metricKind === 'height') {
          const normH = val ? (/^身高/.test(val) ? val : `身高${/cm|厘米|米/i.test(val) ? val : `${val}cm`}`) : '';
          const hRe = /(?:身高[约大左右近]?\s*)?(?:1\d{2}(?:\.\d+)?\s*(?:cm|CM|厘米)|1\.\d{1,2}\s*米)/i;
          if (hRe.test(face)) face = normH ? face.replace(hRe, normH) : face.replace(hRe, '');
          else if (normH) face = face ? `${cleanStr(face)}，${normH}。` : `${normH}。`;
        } else {
          const normW = val ? (/^体重/.test(val) ? val : `体重${/kg|公斤|斤/i.test(val) ? val : `${val}kg`}`) : '';
          const wRe = /体重[约大左右近]?\s*\d{2,3}(?:\.\d+)?\s*(?:kg|KG|公斤|斤)/i;
          if (wRe.test(face)) face = normW ? face.replace(wRe, normW) : face.replace(wRe, '');
          else if (normW) face = face ? `${cleanStr(face)}，${normW}。` : `${normW}。`;
        }
        char.appearanceFace = cleanStr(face) ? `${cleanStr(face)}。` : '';
      } else if (metricKind === 'keySize') {
        let detailTxt = String(char.appearanceDetail || '').trim();
        if (sp.gender === '男') {
          const cmClean = val.replace(/\s+/g, '').replace(/CM/i, 'cm').replace(/厘米/, 'cm');
          const normCm = cmClean ? (/cm$/i.test(cmClean) ? cmClean : `${cmClean}cm`) : '';
          if (normCm) {
            const erectRe = /(?!)/gi;
            let hit = false;
            const next = detailTxt.replace(erectRe, (full, prefix, offset, str) => {
              const lb = str.slice(Math.max(0, offset - 6), offset);
              if (/疲软/.test(lb) || /疲软/.test(prefix)) return full;
              hit = true;
              return `${prefix}${normCm}`;
            });
            detailTxt = hit ? next : (detailTxt ? `${normCm}，${cleanStr(detailTxt)}。` : `${normCm}。`);
          }
        } else {
          const cupClean = val.replace(/\s+/g, '').replace(/体型/g, '杯');
          const normCup = cupClean ? (/杯$/.test(cupClean) ? cupClean.toUpperCase() : `${cupClean.toUpperCase()}杯`) : '';
          if (normCup) {
            const cupRe = /(?!)/gi;
            if (cupRe.test(detailTxt)) detailTxt = detailTxt.replace(cupRe, normCup);
            else detailTxt = detailTxt ? `${normCup}，${cleanStr(detailTxt)}。` : `${normCup}。`;
          }
        }
        char.appearanceDetail = cleanStr(detailTxt) ? `${cleanStr(detailTxt)}。` : '';
      }
      char.appearance = [char.appearanceFace, char.appearanceDetail, char.appearanceOutfit]
        .map((x) => String(x || '').trim())
        .filter(Boolean)
        .join('');
      sp._sourceSig = computeSourceSig(char);
    };
    const commitStructChange = (rerender = false) => {
      syncStructuredToLegacyFields(char);
      syncLiveTextareas();
      if (typeof onUpdateRosterHeader === 'function') onUpdateRosterHeader();
      onSave(false);
      if (rerender) onReRender();
    };
    const commitRawLegacyChange = (reparseMetrics = false) => {
      char.appearance = [char.appearanceFace, char.appearanceDetail, char.appearanceOutfit]
        .map((x) => String(x || '').trim())
        .filter(Boolean)
        .join('');
      sp._sourceSig = computeSourceSig(char);
      if (reparseMetrics) {
        const parsed = parseLegacyToStructured(char);
        sp.height = parsed.height;
        sp.weight = parsed.weight;
        sp.keySize = parsed.keySize;
      }
      if (typeof onUpdateRosterHeader === 'function') onUpdateRosterHeader();
      onSave(false);
    };

    // ===== 分区 1（常驻可见）：基础硬指标胶囊栏 =====
    const metricsGrid = document.createElement('div');
    metricsGrid.className = 'struct-metrics-grid';

    const roleCell = buildMiniInput({
      label: '🎭 角色定位',
      value: char.role || '',
      placeholder: '女主 / 男主 / 邻居',
      onChange: (v) => {
        char.role = v;
        if (typeof onUpdateRosterHeader === 'function') onUpdateRosterHeader();
        onSave(false);
      },
    });
    roleCell.cell.classList.add('is-wide');

    const genderCell = document.createElement('div');
    genderCell.className = 'struct-metric-cell';
    const genderLbl = document.createElement('label');
    genderLbl.className = 'struct-metric-label';
    genderLbl.textContent = '⚧ 性别';
    const genderSel = document.createElement('select');
    genderSel.className = 'select-input struct-metric-input';
    genderSel.innerHTML = '<option value="女">女</option><option value="男">男</option>';
    genderSel.value = isMale ? '男' : '女';
    genderSel.addEventListener('change', () => {
      const nextGender = genderSel.value === '男' ? '男' : '女';
      sp.gender = nextGender;
      if (nextGender === '男' && /杯/i.test(String(sp.keySize || ''))) {
        sp.keySize = '';
      } else if (nextGender === '女' && /cm|厘米/i.test(String(sp.keySize || ''))) {
        sp.keySize = '';
      }
      commitStructChange(true);
    });
    genderCell.append(genderLbl, genderSel);

    const ageCell = buildMiniInput({
      label: '🎂 年龄',
      value: sp.age,
      placeholder: '如 18岁',
      onChange: (v) => {
        sp.age = v;
        commitStructChange(false);
      },
    });

    const heightCell = buildMiniInput({
      label: '📏 身高',
      value: sp.height,
      placeholder: isMale ? '如 175cm' : '如 168cm',
      onChange: (v) => {
        sp.height = v;
        upsertMetricIntoAppearance('height', v);
        syncLiveTextareas();
        onSave(false);
      },
    });

    const weightCell = buildMiniInput({
      label: '⚖️ 体重',
      value: sp.weight,
      placeholder: isMale ? '如 65kg' : '如 52kg',
      onChange: (v) => {
        sp.weight = v;
        upsertMetricIntoAppearance('weight', v);
        syncLiveTextareas();
        onSave(false);
      },
    });

    const sizeCell = buildMiniInput({
      label: '✨ 气质标签',
      value: sp.keySize,
      placeholder: isMale ? '如 沉稳冷静' : '如 温柔坚定',
      onChange: (v) => {
        sp.keySize = v;
        upsertMetricIntoAppearance('keySize', v);
        syncLiveTextareas();
        onSave(false);
      },
    });

    const basicMetricsGrid = document.createElement('div');
    basicMetricsGrid.className = 'struct-metrics-mini-grid';
    basicMetricsGrid.dataset.dossierSec = 'basic_info';
    basicMetricsGrid.dataset.dossierPinTop = '1';
    basicMetricsGrid.append(roleCell.cell, genderCell, ageCell.cell);

    const bodyMetricsGrid = document.createElement('div');
    bodyMetricsGrid.className = 'struct-metrics-mini-grid';
    bodyMetricsGrid.dataset.dossierSec = 'basic_info';
    bodyMetricsGrid.append(heightCell.cell, weightCell.cell, sizeCell.cell);

    baseCard.append(basicMetricsGrid, bodyMetricsGrid);

    // ===== 顶部常驻【板块页签栏】（三列模式下自动隐藏） =====
    const relCount = Array.isArray(char.relationships) ? char.relationships.filter((r) => String(r?.target || '').trim()).length : 0;
    const attrCount = Array.isArray(char.attributes) ? char.attributes.filter((a) => String(a?.key || a?.value || '').trim()).length : 0;
    const filterBar = document.createElement('div');
    filterBar.className = 'struct-sec-filter-bar';
    for (const t of DOSSIER_TABS) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `struct-sec-filter-btn${getActiveDossierTab() === t.key ? ' is-active' : ''}`;
      btn.dataset.tabKey = t.key;
      let labelTxt = t.label;
      if (t.key === 'relations' && (relCount + attrCount) > 0) labelTxt = `${t.label} (${relCount + attrCount})`;
      btn.textContent = labelTxt;
      btn.addEventListener('click', () => {
        applyDossierSectionFilter(detailCol || baseCard.parentElement, t.key, { resetScroll: true });
      });
      filterBar.appendChild(btn);
    }
    pinnedWrap.appendChild(filterBar);

    if (pinnedHeaderHost) {
      pinnedHeaderHost.appendChild(pinnedWrap);
      baseCard.dataset.detachedHeader = '1';
    } else {
      baseCard.appendChild(pinnedWrap);
    }

    // ===== Column 1：精简纯写作设定（合并生图拆碎栏位，100% 无损直写原始字段） =====
    const bgBox = buildFieldBox({
      icon: '📖',
      title: '身份背景与住址',
      sectionTag: 'basic_info',
      value: char.background || '',
      placeholder: '学校/职业、住址门牌、来历背景与过往渊源...',
      rows: 3,
      onChange: (v) => {
        char.background = v;
        commitRawLegacyChange(false);
      },
    });
    baseCard.appendChild(bgBox);

    const appFaceBox = buildFieldBox({
      icon: '✨',
      title: '外貌特征',
      sectionTag: 'basic_info',
      value: char.appearanceFace || '',
      placeholder: '脸型五官、发型发色、整体身形与辨识气质...',
      rows: 3,
      onChange: (v) => {
        char.appearanceFace = v;
        commitRawLegacyChange(false);
      },
    });
    baseCard.appendChild(appFaceBox);

    const appNudeBox = buildFieldBox({
      icon: '🌸',
      title: '体态与随身特征',
      sectionTag: 'basic_info',
      value: char.appearanceDetail || '',
      placeholder: isMale
        ? '肩背体型、动作习惯与随身配饰特征（可选）...'
        : '身姿仪态、标志印记与风格细节（可选）...',
      rows: 3,
      onChange: (v) => {
        char.appearanceDetail = v;
        commitRawLegacyChange(false);
      },
    });
    baseCard.appendChild(appNudeBox);

    // ===== Column 2：性格与说话语气（置顶于「性格与羁绊关系」列） =====
    const personalityBox = buildFieldBox({
      icon: '🧠',
      title: '性格与行为习惯',
      sectionTag: 'story_records',
      value: char.personality || '',
      placeholder: '日常性格反差、原则底线与紧张/专注时的小动作...',
      rows: 3,
      onChange: (v) => {
        char.personality = v;
        char.traits = v;
        onSave(false);
      },
    });
    personalityBox.dataset.dossierPinTop = '1';
    baseCard.appendChild(personalityBox);

    const speechBox = buildFieldBox({
      icon: '🗣️',
      title: '说话语气与称呼',
      sectionTag: 'story_records',
      value: char.speechStyle || '',
      placeholder: '平时怎么称呼主角、说话温和/清冷/利落、口癖习惯...',
      rows: 2,
      onChange: (v) => {
        char.speechStyle = v;
        char._speechStyleTouched = true;
        onSave(false);
      },
    });
    baseCard.appendChild(speechBox);

    syncLiveTextareas = () => {
      const pairs = [
        [appFaceBox.querySelector('textarea'), char.appearanceFace],
        [appNudeBox.querySelector('textarea'), char.appearanceDetail],
      ];
      for (const [ta, val] of pairs) {
        if (ta && document.activeElement !== ta && ta.value !== (val || '')) {
          ta.value = val || '';
          ta.style.height = 'auto';
          ta.style.height = `${Math.max(44, ta.scrollHeight + 2)}px`;
        }
      }
    };

    return baseCard;
  }

  window.NovelCharProfileUI = {
    hydrateStructuredProfile,
    migrateCharacterRename,
    syncStructuredToLegacyFields,
    appendOutfitToWardrobeIfNew,
    scrubWardrobeDuplicates,
    cleanOutfitPhrase,
    renderStructuredBaseCard,
    applyDossierSectionFilter,
    getActiveDossierTab,
  };
})();
