import { h } from '../dom.ts';

export function mountAbout(root: HTMLElement): () => void {
  const link = (href: string, text: string) => h('a', { href, target: '_blank', rel: 'noopener noreferrer' }, text);
  root.append(
    h('h1', null, '关于与致谢'),
    h('section', { class: 'about' },
      h('h2', null, '这是什么'),
      h('p', null, 'English Reader 是一个只给自己用的纯静态英语分级阅读工具：B1 / B2 / C1 三个级别，点词即查中文词典，生词本和阅读进度只保存在本机浏览器里（localStorage），没有账号、没有服务器、没有任何统计上报。'),
      h('h2', null, '文章'),
      h('p', null, '当前所有文章均为 AI 生成的原创示例文本，不以任何受版权保护的文章为底稿。'),
      h('h2', null, '名著赏析'),
      h('p', null, '「名著」栏目的原文选段全部来自 ', link('https://www.gutenberg.org/', 'Project Gutenberg'),
        ' 收录的公有领域（public domain）作品，均为 1930 年以前出版、在美国已进入公有领域的版本；每篇页面都注明了所用 Project Gutenberg 电子书编号与链接。'
        + '本站只摘录作者正文，已去除 Project Gutenberg 的页眉、页脚与许可声明；各篇的英文导读（Background）、注释与赏析（Appreciation）为本站撰写。'
        + '“Project Gutenberg” 是 Project Gutenberg Literary Archive Foundation 的注册商标，本站与其无任何关联，也未获其背书。如你所在地区的版权法不同，请自行确认作品在当地的版权状态。'),
      h('h2', null, '内置常用词'),
      h('p', null, '生词本里固定放着约 1500 个日常高频英语词，打开就能看到，不用导入。词表按 ECDICT 的 frq 字段（当代语料库词频序，数字越小越常用）从高到低选取，只保留词元：去掉没有独立义项的词形变化（例如 was、went 归入 be、go）、专名和无效记号；left、better、building 这类本身有自己意思的词会单独留下。中文释义和音标来自同一份 ECDICT。这些词不能删除。备份文件只保存你的学习进度（是否已掌握、复习安排），不会把 1500 条释义再存一遍；导入时按单词对上号，写回进度，不会覆盖你自己收录的生词。'),
      h('h2', null, '歌词'),
      h('p', null, '本站不提供、也不收录任何歌词。「歌词」栏目里的歌曲全部来自你自己导入的 JSON 文件，只保存在这台设备的浏览器里（localStorage），不会上传。导入和导出都在「生词本」或「设置」：一次「导入 JSON」、一次「导出 JSON」，阅读记录、生词和歌词在一起。原来的歌词文件（english-reader-lyrics）也可以用这个「导入 JSON」，只会合并歌曲，不会删掉本机已有的歌。'
        + '歌词的难度是按与文章相同的词汇覆盖率规则自动估计的，仅供参考。为了让歌词里的词也能查到，歌词阅读器额外使用一个更大的 ECDICT 子集（带 CEFR 等级或词频前 2 万的常用词及其词形），并为 gonna、\'cause、y\'all、nothin\' 等口语/唱词写法附了简短说明。'),
      h('h2', null, '难度自测'),
      h('p', null, '「自测」的认词题从 CEFR-J（A2–B2）和 Octanove（C1–C2）词表中随机抽词，释义取自 ECDICT；假词由程序拼合真实词的片段生成，并与 ECDICT 全部词条和词形核对过，确保不是真实单词。阅读题的短文节选自本站文章，题目为本站原创。结果只是粗略估计，仅供选择起步难度参考。'),
      h('h2', null, '数据来源与许可'),
      h('ul', null,
        h('li', null, h('strong', null, 'ECDICT'), '（开源英汉词典数据库，MIT 许可证）：音标、中文释义、词形变化（exchange）、考试标签、柯林斯星级。© skywind3000，',
          link('https://github.com/skywind3000/ECDICT', 'github.com/skywind3000/ECDICT'), '。本站只使用其中的一个子集：文章、名著和难度自测用到的词条，歌词阅读器用的常用词，以及生词本内置的约 1500 个高频词（取自其中的 frq 词频序和中文释义）。'),
        h('li', null, h('strong', null, 'CEFR-J Wordlist Version 1.5'), '（词的 CEFR 等级，A1–B2）：Compiled by Yukio Tono, Tokyo University of Foreign Studies. Retrieved from ',
          link('http://www.cefr-j.org/download.html', 'cefr-j.org/download.html'), '。版权归东京外国语大学 Tono 研究室（Tono Laboratory, TUFS）所有；数据由 ',
          link('https://github.com/openlanguageprofiles/olp-en-cefrj', 'Open Language Profiles'), ' 提供。CEFR-J 词表可免费用于研究和商业目的，须注明出处；其不对数据的准确性负责。'),
        h('li', null, h('strong', null, 'Octanove Vocabulary Profile C1/C2 (ver 1.0)'), '（词的 CEFR 等级，C1–C2）：Octanove Labs，依据 ',
          link('https://creativecommons.org/licenses/by-sa/4.0/', 'Creative Commons Attribution-ShareAlike 4.0 International（CC BY-SA 4.0）'),
          ' 许可使用。本站词典分片中的 C1/C2 等级字段派生自该词表，同样以 CC BY-SA 4.0 提供')),
      h('h2', null, '浏览器能力'),
      h('p', null, '发音使用浏览器自带的语音合成（Web Speech API），能否发声以及音色取决于你的系统是否安装了英文语音。音标来自 ECDICT，仅供参考。'),
      h('p', null, h('a', { href: '#/settings' }, '← 回到设置'))),
  );
  return () => {};
}
