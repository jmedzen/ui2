/**
 * Search text normalisation (learning audit item 9).
 *
 * The catalog is in Traditional Chinese. Readers overseas often type
 * Simplified (金刚经), and titles use variant forms (玅境) and separators
 * (雜阿含經．…) that a reader does not type. Both the query and the searched
 * text are folded to one form before matching: Traditional → Simplified for
 * the characters that occur in the catalog, variants to their common form,
 * and separators and spaces removed. Display is never changed.
 *
 * The table covers the Traditional characters used in course titles, topics
 * and places; a missing character only means that one character is compared
 * as typed, exactly as before.
 */

/** Pairs: Traditional (or variant) followed by its folded form. */
const PAIRS =
  '並并亂乱亞亚佔占來来侶侣係系個个們们偽伪備备傳传債债億亿優优兒儿內内兩两則则剛刚劍剑勝胜勢势勸劝啟启喫吃嗎吗嘗尝嚴严國国' +
  '園园圓圆圖图執执報报場场塊块墮堕壞坏壢坜壽寿夠够夢梦學学宮宫實实寶宝將将專专對对導导屍尸峽峡師师幫帮幾几廚厨廟庙廣广廳厅' +
  '彈弹彌弥彙汇後后徑径從从復复悅悦惡恶惱恼愛爱憂忧憶忆懇恳應应懺忏懼惧戰战戶户捨舍揚扬揮挥搶抢攝摄敗败敵敌數数於于時时書书' +
  '會会東东條条棄弃業业極极榮荣樂乐樓楼標标樣样樹树橋桥機机橫横歎叹歡欢歷历歸归殺杀毘毗氣气決决沒没涼凉淨净淺浅減减準准溫温' +
  '滄沧滅灭滿满漢汉潑泼濟济灣湾災灾為为烏乌無无煩烦燈灯燒烧爭争爾尔狀状猶犹獄狱獅狮獨独獻献獼猕現现璣玑畢毕畫画異异當当發发' +
  '盜盗盡尽眾众礙碍禪禅禮礼稱称積积窮穷節节簡简糧粮糾纠約约紅红紐纽紛纷細细終终絃弦結结綁绑經经維维網网緣缘練练總总繩绳繼继' +
  '續续缽钵罵骂羅罗義义習习聖圣聞闻聲声聽听脅胁脫脱腦脑膽胆臏膑臨临與与興兴舊旧莊庄華华萬万葉叶蓮莲薩萨藝艺藥药蘇苏蘭兰處处' +
  '虛虚虯虬蝨虱術术裝装裡里襲袭見见規规覓觅視视親亲覺觉覽览觀观訊讯討讨訓训記记訶诃診诊評评詞词詩诗詰诘話话該该認认語语誠诚' +
  '誦诵說说誰谁調调談谈諍诤論论諦谛諫谏諸诸諾诺謂谓講讲識识譯译議议護护譽誉讀读變变讓让讚赞豬猪財财貢贡貧贫貪贪貴贵資资賊贼' +
  '賢贤賣卖質质賴赖趙赵踐践躓踬車车軍军載载輕轻輩辈輪轮轉转辦办辯辩這这連连進进過过達达遠远遺遗還还鄔邬鄰邻醜丑醫医釋释釣钓' +
  '錯错鐘钟長长門门閉闭開开閑闲間间閻阎闍阇關关陣阵陸陆隨随際际雙双雜杂雞鸡離离難难雲云電电霧雾靈灵靜静韓韩頌颂預预頓顿領领' +
  '頭头頻频題题願愿顛颠顧顾顯显風风飲饮養养馬马騙骗驗验驢驴體体鬪斗鳥鸟鳴鸣鴛鸳鴦鸯鵡鹉鸚鹦麼么黃黄點点齋斋龍龙龐庞龜龟孫孙' +
  '庫库張张強强厭厌問问癡痴磯矶種种箇个糞粪迴回選选雖虽須须魚鱼玅妙裏里爲为説说峯峰鬥斗價价區区參参劃划闡阐齊齐嚮向衆众讃赞';

const FOLD = new Map<string, string>();
for (let i = 0; i + 1 < PAIRS.length; i += 2) FOLD.set(PAIRS[i], PAIRS[i + 1]);

/** Punctuation and spacing that titles use but readers do not type. */
const SEPARATORS = /[\s．·・•‧.。、，,：:；;「」『』《》〈〉()（）【】[\]_\-—–~～!?！？'"“”‘’]+/g;

/** Folds text for matching: lower-case, Simplified, no separators. */
export function foldForSearch(text: string): string {
  const lower = String(text || '').toLowerCase().replace(SEPARATORS, '');
  let out = '';
  for (const ch of lower) out += FOLD.get(ch) ?? ch;
  return out;
}
