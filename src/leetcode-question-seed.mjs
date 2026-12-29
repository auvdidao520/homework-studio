// Original Chinese exercises inspired by linked public problem descriptions; examples and solutions are independently authored.
export const LEETCODE_BANK_UNIT='LeetCode 算法进阶';
export const LEETCODE_BANK_SOURCE='leetcode-adapted-v1';
export const LEETCODE_SEED=Object.freeze([
  {
    "unit": "LeetCode 算法进阶",
    "source": "leetcode-adapted-v1",
    "concept": "滑动窗口",
    "prompt": "日志串只保留事件标签。找出一段最长的连续日志，使任意标签在这一段中至多出现一次；返回长度。例：s='tacatgca'。要求单次扫描，并解释窗口左界何时移动。\n（原创改编；题型来源：LeetCode #3 Longest Substring Without Repeating Characters，官方原题：https://leetcode.com/problems/longest-substring-without-repeating-characters/）",
    "referenceAnswer": "4，例如 'catg' 或 'atgc'。用 last 记录字符上次下标，left=0；右界 r 扫描字符 c，left=max(left,last.get(c,-1)+1)，再设置 last[c]=r、更新 best=max(best,r-left+1)。左界不后退，每个字符处理常数次。时间 O(n)，空间 O(min(n,字符集大小))。",
    "hint": "窗口只在重复字符仍处于当前窗口时收缩。",
    "itemType": "解答",
    "difficulty": "中等",
    "examMethod": null
  },
  {
    "unit": "LeetCode 算法进阶",
    "source": "leetcode-adapted-v1",
    "concept": "双指针",
    "prompt": "给定测量残差 a=[-4,-2,-1,0,1,2,3,3]，找出所有由不同下标选出的三个数、和为0的无序数值组合。重复数值组合只输出一次。给出比三重循环更快的算法。\n（原创改编；题型来源：LeetCode #15 3Sum，官方原题：https://leetcode.com/problems/3sum/）",
    "referenceAnswer": "[-4,1,3],[-2,-1,3],[-2,0,2],[-1,0,1]。排序，外层固定 i，跳过重复 a[i]；l=i+1,r=n-1，和小于0则 l++、大于0则 r--，等于0则记结果并越过两端重复值。时间 O(n²)，排序和结果之外空间依实现，双指针 O(1)。",
    "hint": "排序后固定第一个数，剩下两个数之和单调可调。",
    "itemType": "解答",
    "difficulty": "中等",
    "examMethod": null
  },
  {
    "unit": "LeetCode 算法进阶",
    "source": "leetcode-adapted-v1",
    "concept": "双指针",
    "prompt": "从 a=[-3,-2,0,1,2,4,5] 中挑出四个不同位置，要求数值总和为4。列出不重复的升序四元组，给出 O(n³) 方法，说明大整数求和如何避免溢出。\n（原创改编；题型来源：LeetCode #18 4Sum，官方原题：https://leetcode.com/problems/4sum/）",
    "referenceAnswer": "[-3,-2,4,5],[-3,0,2,5],[-3,1,2,4],[-2,0,1,5],[-2,0,2,4]。先排序，枚举两个固定下标 i<j（各层跳过相同值），余下区间用双指针求 target-a[i]-a[j]；命中后跳过重复值。时间 O(n³)，额外指针空间 O(1)，另计排序/结果。定长整数语言用更宽类型求和。",
    "hint": "将四数枚举降为两个固定值加一次线性扫描。",
    "itemType": "解答",
    "difficulty": "中等",
    "examMethod": null
  },
  {
    "unit": "LeetCode 算法进阶",
    "source": "leetcode-adapted-v1",
    "concept": "动态规划",
    "prompt": "某服务 8 个时间段的净收益为 [-5,4,-1,3,-7,6,2,-3]。只允许购买一个非空连续时间区段，问最大净收益。设计算法处理全负数组。\n（原创改编；题型来源：LeetCode #53 Maximum Subarray，官方原题：https://leetcode.com/problems/maximum-subarray/）",
    "referenceAnswer": "最大 8（6+2）。令 end=a[0],best=end；对后续 x 更新 end=max(x,end+x)，best=max(best,end)。end 表示恰在当前位置结束的最优区段，负的旧前缀应丢弃。全负时初始化为首元素仍正确。时间 O(n)，额外空间 O(1)。",
    "hint": "区分全局最优与必须以当前元素结尾的局部最优。",
    "itemType": "解答",
    "difficulty": "中等",
    "examMethod": null
  },
  {
    "unit": "LeetCode 算法进阶",
    "source": "leetcode-adapted-v1",
    "concept": "排序与区间",
    "prompt": "预约系统接收无序闭区间 [[9,11],[1,3],[3,5],[8,10],[14,16]]。合并所有有交集（含端点相接）的区间，输出按起点排序的互斥占用区间。\n（原创改编；题型来源：LeetCode #56 Merge Intervals，官方原题：https://leetcode.com/problems/merge-intervals/）",
    "referenceAnswer": "[[1,5],[8,11],[14,16]]。按起点排序；维护最后一个输出区间 [l,r]。若新起点≤r，更新 r=max(r,newR)；否则新增区间。因后续起点单调递增，不会重新与已封闭区间相交。时间 O(n log n)，输出 O(n)。",
    "hint": "排序后只需要比较最后一个已合并区间。",
    "itemType": "解答",
    "difficulty": "中等",
    "examMethod": null
  },
  {
    "unit": "LeetCode 算法进阶",
    "source": "leetcode-adapted-v1",
    "concept": "双指针",
    "prompt": "系统的优先级只有 0、1、2。要求把 a=[2,1,0,2,0,1,2] 就地按优先级排列，不另建等长数组，且单次扫描。说明交换后何时不能立即递增扫描指针。\n（原创改编；题型来源：LeetCode #75 Sort Colors，官方原题：https://leetcode.com/problems/sort-colors/）",
    "referenceAnswer": "[0,0,1,1,2,2,2]。lo=i=0,hi=n-1。区间 [0,lo) 都是0，[lo,i) 都是1，(hi,n) 都是2。while i<=hi：a[i]==0则与lo交换，lo++,i++；为1则 i++；为2则与hi交换，hi--，i不动，因为交换来的值还未知。时间 O(n)，空间 O(1)。",
    "hint": "三个已确认区域之外只有一个未知区域。",
    "itemType": "解答",
    "difficulty": "中等",
    "examMethod": null
  },
  {
    "unit": "LeetCode 算法进阶",
    "source": "leetcode-adapted-v1",
    "concept": "哈希与数组",
    "prompt": "散乱且可能重复的编号 [18,5,3,4,10,2,5,11,12]，找出最长的一段连续整数编号，不要求它们在输入中相邻。目标平均 O(n)。\n（原创改编；题型来源：LeetCode #128 Longest Consecutive Sequence，官方原题：https://leetcode.com/problems/longest-consecutive-sequence/）",
    "referenceAnswer": "长度4，对应 2、3、4、5。把编号放入集合 S；只对满足 x-1 不在 S 的 x 向右递增计数，更新最大长度。每个唯一值仅被其连续段的起点扫描一次。期望时间 O(n)，空间 O(n)。",
    "hint": "不要从每个编号重新向两侧扩展，只从段首扫描。",
    "itemType": "解答",
    "difficulty": "中等",
    "examMethod": null
  },
  {
    "unit": "LeetCode 算法进阶",
    "source": "leetcode-adapted-v1",
    "concept": "动态规划",
    "prompt": "令报文 s='rainbowrain'，词表 ['rain','bow','rainb','ow']。判断能否完整切分为词表中的词（词可复用，字符不可漏掉）。不要只采用最长前缀贪心。\n（原创改编；题型来源：LeetCode #139 Word Break，官方原题：https://leetcode.com/problems/word-break/）",
    "referenceAnswer": "可以，例如 rain|bow|rain。dp[i] 表示前 i 个字符可切分，dp[0]=true；扫描 i，若存在词 w，i≥len(w)、dp[i-len(w)] 为真且尾部匹配 w，则 dp[i]=true。时间 O(n·词数·最大词长)（直接字符比较），空间 O(n)。可用 Trie 加速匹配。",
    "hint": "判断每个前缀是否可切分，而不是固定第一次找到的前缀。",
    "itemType": "解答",
    "difficulty": "中等",
    "examMethod": null
  },
  {
    "unit": "LeetCode 算法进阶",
    "source": "leetcode-adapted-v1",
    "concept": "动态规划",
    "prompt": "给定有正负数、可能含0的序列 [-2,4,-3,0,2,-5]。求所有非空连续段中元素乘积最大值。要求 O(n)，解释为什么只保存最大的前缀积会失败。\n（原创改编；题型来源：LeetCode #152 Maximum Product Subarray，官方原题：https://leetcode.com/problems/maximum-product-subarray/）",
    "referenceAnswer": "最大24，由 [-2,4,-3] 得到。初始化 hi=lo=best=a[0]；对 x 同时计算 newHi=max(x,x*hi,x*lo)，newLo=min(x,x*hi,x*lo)，更新 hi,lo 与 best。负数会将最小积翻成最大积，0 会自然重置。时间 O(n)，空间 O(1)。",
    "hint": "负数改变大小关系，同时保存当前位置结尾的最大与最小积。",
    "itemType": "解答",
    "difficulty": "中等",
    "examMethod": null
  },
  {
    "unit": "LeetCode 算法进阶",
    "source": "leetcode-adapted-v1",
    "concept": "前缀和与哈希",
    "prompt": "连续六个时间段的净增量为 [-2,2,3,-3,2,1]。找出净增量合计恰为3的非空连续区段数，区段由起止下标唯一确定。要求平均 O(n)，并解释负数为什么会使普通双指针失效。\n（原创改编；题型来源：LeetCode #560 Subarray Sum Equals K，官方原题：https://leetcode.com/problems/subarray-sum-equals-k/）",
    "referenceAnswer": "5 段，闭区间下标为 (0,2)、(0,5)、(2,2)、(2,5)、(4,5)。用前缀累计和 S 与频次表 F，初始化 F[0]=1,S=0,ans=0。读入 x：S+=x；ans+=F.get(S-3,0)；F[S]=F.get(S,0)+1。相同前缀和对应不同起点，必须记录频次。先计数再登记避免空段。负数使区间和对端点不单调。期望时间 O(n)，空间 O(n)。",
    "hint": "区间和等于两个前缀和之差；记录某个前缀值此前出现过多少次。",
    "itemType": "解答",
    "difficulty": "中等",
    "examMethod": null
  },
  {
    "unit": "LeetCode 算法进阶",
    "source": "leetcode-adapted-v1",
    "concept": "图论",
    "prompt": "区域状态矩阵 [[1,0,1,1],[1,1,0,0],[0,0,1,0],[1,0,1,1]] 中，1 为活动节点；只允许上下左右相邻节点连通。统计相互独立的活动区域数，输入不必保留。\n（原创改编；题型来源：LeetCode #200 Number of Islands，官方原题：https://leetcode.com/problems/number-of-islands/description/）",
    "referenceAnswer": "4 个：左上3个，右上2个，右下3个，左下1个。双重扫描网格，遇未访问的1时答案+1，用队列或栈扩展四邻域并立即标为访问。每格最多入队或入栈一次。时间 O(mn)，最坏辅助空间 O(mn)。",
    "hint": "对每个新发现的活动节点，一次性标记其整个连通分量。",
    "itemType": "解答",
    "difficulty": "中等",
    "examMethod": null
  },
  {
    "unit": "LeetCode 算法进阶",
    "source": "leetcode-adapted-v1",
    "concept": "图论",
    "prompt": "任务 0 至 4 的依赖边（前置→后置）为 [(0,1),(1,3),(2,3),(3,4),(4,1)]。判断是否存在完成全部任务的顺序，并给出线性复杂度的通用判断方法。\n（原创改编；题型来源：LeetCode #207 Course Schedule，官方原题：https://leetcode.com/problems/course-schedule/）",
    "referenceAnswer": "不存在，1→3→4→1 成环。Kahn 算法：统计入度、将入度0任务入队；弹出后删除其出边，将新入度0节点入队。处理总数等于任务数才可完成。时间 O(V+E)，空间 O(V+E)。",
    "hint": "循环依赖中的任务无法等到所有前置任务完成。",
    "itemType": "解答",
    "difficulty": "中等",
    "examMethod": null
  },
  {
    "unit": "LeetCode 算法进阶",
    "source": "leetcode-adapted-v1",
    "concept": "二分查找",
    "prompt": "有一个编号数组，原始顺序严格递增且无重复，但存储时从未知位置断开并循环拼接。现读出 a=[18,24,31,2,5,11,14]。分别查询 11、20 的位置（从0开始，不存在返回-1）。要求 O(log n)，不得先排序。\n（原创改编；题型来源：LeetCode #33 Search in Rotated Sorted Array，官方原题：https://leetcode.com/problems/search-in-rotated-sorted-array/）",
    "referenceAnswer": "11 的位置为5，20返回-1。二分时 l=0,r=n-1，m=l+(r-l)//2。若 a[m]==target 则返回 m。若 a[l]≤a[m]，左半段有序；当 a[l]≤target<a[m] 时 r=m-1，否则 l=m+1。否则右半段有序；当 a[m]<target≤a[r] 时 l=m+1，否则 r=m-1。循环终止仍未找到返回-1。每轮减半，时间 O(log n)，额外空间 O(1)。",
    "hint": "旋转后的区间至少有一半有序，先判断有序的一半是否包含目标。",
    "itemType": "解答",
    "difficulty": "中等",
    "examMethod": null
  },
  {
    "unit": "LeetCode 算法进阶",
    "source": "leetcode-adapted-v1",
    "concept": "树与堆",
    "prompt": "从相同指标可能多次出现的数列 [11,4,8,11,9,2,5] 求第3大的元素（重复值按位置计数），要求不用对全部数据排序。\n（原创改编；题型来源：LeetCode #215 Kth Largest Element in an Array，官方原题：https://leetcode.com/problems/kth-largest-element-in-an-array/）",
    "referenceAnswer": "9。维护容量 k 的最小堆；依次读入元素，堆未满则加入，已满且 x>堆顶则替换堆顶。最终堆保留 k 个最大的元素，堆顶即第 k 大。时间 O(n log k)，空间 O(k)。",
    "hint": "只保留目前出现过的 k 个最大值。",
    "itemType": "解答",
    "difficulty": "中等",
    "examMethod": null
  },
  {
    "unit": "LeetCode 算法进阶",
    "source": "leetcode-adapted-v1",
    "concept": "动态规划",
    "prompt": "商城代币面额为 2、5、8，每种不限数量。要恰好支付 19，求最少代币数，无法支付则返回 -1；设计能处理无法组成金额的通用算法。\n（原创改编；题型来源：LeetCode #322 Coin Change，官方原题：https://leetcode.com/problems/coin-change/description/）",
    "referenceAnswer": "5 枚，例如 8+5+2+2+2。dp[0]=0，其余初始化无穷，对金额 a 从1递增，对面额 c≤a 更新 dp[a]=min(dp[a],dp[a-c]+1)，无穷返回-1。对样例 dp[19]=5。时间 O(A·k)，空间 O(A)。",
    "hint": "以最后加入的代币作为状态转移来源，不能假定大面额贪心总最优。",
    "itemType": "解答",
    "difficulty": "中等",
    "examMethod": null
  },
  {
    "unit": "LeetCode 算法进阶",
    "source": "leetcode-adapted-v1",
    "concept": "动态规划",
    "prompt": "任务工作量为 [3,4,5,6,8]，需要分给两人、每个任务不可拆分，要求总工作量完全相同。判断能否做到，并说明为何一维 DP 更新必须从大到小。\n（原创改编；题型来源：LeetCode #416 Partition Equal Subset Sum，官方原题：https://leetcode.com/problems/partition-equal-subset-sum/description/）",
    "referenceAnswer": "可以，总量26，每人13；[5,8] 与 [3,4,6]。目标 T=总量/2（总量奇数直接失败）。dp[0]=true，逐个任务 x，对 j=T 到 x 逆序更新 dp[j]|=dp[j-x]，防止同一次任务被重复使用。时间 O(nT)，空间 O(T)。",
    "hint": "归约为每个值最多用一次，是否能精确达到半数总量。",
    "itemType": "解答",
    "difficulty": "中等",
    "examMethod": null
  },
  {
    "unit": "LeetCode 算法进阶",
    "source": "leetcode-adapted-v1",
    "concept": "滑动窗口",
    "prompt": "故障诊断要求日志片段含事件 A、A、B、C（重复 A 必须出现两次）。日志 s='DABCAADBC'，求一个最短连续片段；无解则空串。要求 O(n+m)。\n（原创改编；题型来源：LeetCode #76 Minimum Window Substring，官方原题：https://leetcode.com/problems/minimum-window-substring/）",
    "referenceAnswer": "'ABCA'（位置1至4，长度4）。以 need 计需求次数，have 计窗口次数；右界扫描，只有 have[c] 刚达到 need[c] 时满足类别数加1。所有类别满足后不断记录最短并左缩，某计数低于需求时停止。时间 O(n+m)，空间 O(字符种类)。",
    "hint": "用频次判断需求，不是只检查每个字符有无出现。",
    "itemType": "解答",
    "difficulty": "困难",
    "examMethod": "滑动窗口"
  },
  {
    "unit": "LeetCode 算法进阶",
    "source": "leetcode-adapted-v1",
    "concept": "栈与队列",
    "prompt": "滑动监控窗覆盖最近3个测量点，数据 [4,1,7,3,6,2,8,5]。求每个完整窗口的最大值，要求全部窗口合计 O(n)。\n（原创改编；题型来源：LeetCode #239 Sliding Window Maximum，官方原题：https://leetcode.com/problems/sliding-window-maximum/）",
    "referenceAnswer": "[7,7,7,6,8,8]。用双端队列存下标，值单调不增；新下标 i 到来先删除队首≤i-k 的过期下标，再从队尾删除值≤a[i] 的元素、加入 i。i≥k-1 时队首即最大。每个下标最多进出一次，时间 O(n)，空间 O(k)。",
    "hint": "只让可能成为未来窗口最大值的下标留在队列中。",
    "itemType": "解答",
    "difficulty": "困难",
    "examMethod": "栈与队列"
  },
  {
    "unit": "LeetCode 算法进阶",
    "source": "leetcode-adapted-v1",
    "concept": "哈希与数组",
    "prompt": "未排序编号 [6,1,2,-4,2,5] 中，找出最早缺失的正整数编号。允许改写数组，但要求 O(n) 时间和 O(1) 额外空间。说明如何避免重复值引起无限交换。\n（原创改编；题型来源：LeetCode #41 First Missing Positive，官方原题：https://leetcode.com/problems/first-missing-positive/）",
    "referenceAnswer": "3。长度 n 的数组中答案必在1..n+1。对每个位置 i，若 1≤a[i]≤n 且 a[a[i]-1]!=a[i]，把 a[i] 与目标位置 a[i]-1 交换，重复直到不可移动。再顺序找首个 a[i]!=i+1，返回 i+1；全正确则 n+1。每次有效交换至少安置一个值，时间 O(n)，空间 O(1)。",
    "hint": "把数组位置本身当作编号是否出现的标记位。",
    "itemType": "解答",
    "difficulty": "困难",
    "examMethod": "哈希与数组"
  },
  {
    "unit": "LeetCode 算法进阶",
    "source": "leetcode-adapted-v1",
    "concept": "双指针",
    "prompt": "直线地形高度 [4,1,3,0,2,5,1,4]，每格宽度1，求雨后能留住的水量。设计算法只用常数额外空间，解释何时可以确定一侧的积水。\n（原创改编；题型来源：LeetCode #42 Trapping Rain Water，官方原题：https://leetcode.com/problems/trapping-rain-water/）",
    "referenceAnswer": "13。每格水位为 min(左侧最高,右侧最高)，减去本格高度。双指针从两端开始，维护 Lmax、Rmax；若 Lmax≤Rmax，则左格的限制已由左侧确定，累加 Lmax-a[l] 并推进左侧；否则处理右侧。移动后更新对应最大值。逐格积水 [0,3,1,4,2,0,3,0]，合计13。时间 O(n)，空间 O(1)。",
    "hint": "较低的已知边界先确定水位，因为另一侧已有不低于它的边界。",
    "itemType": "解答",
    "difficulty": "困难",
    "examMethod": "双指针"
  },
  {
    "unit": "LeetCode 算法进阶",
    "source": "leetcode-adapted-v1",
    "concept": "栈与队列",
    "prompt": "条形图 [4,2,6,5,1,4] 的每根条宽为1。求轴对齐矩形在条形轮廓内的最大面积；不得枚举所有左右端点。\n（原创改编；题型来源：LeetCode #84 Largest Rectangle in Histogram，官方原题：https://leetcode.com/problems/largest-rectangle-in-histogram/）",
    "referenceAnswer": "最大10，取高度6及5相邻的两列，矩形高5、宽2。维护非递减高度的索引栈，扫描到比栈顶矮的柱子时弹出 h，对该 h 计算横向范围宽度=i-(新栈顶或-1)-1；末尾用虚拟高度0清栈。每柱最多入栈、出栈一次，时间 O(n)，空间 O(n)。",
    "hint": "遇到更矮柱子时，栈顶高度的右边界已知。",
    "itemType": "解答",
    "difficulty": "困难",
    "examMethod": "栈与队列"
  },
  {
    "unit": "LeetCode 算法进阶",
    "source": "leetcode-adapted-v1",
    "concept": "树与堆",
    "prompt": "三个各自有序的链表分别为 1→7→9、2→4→10、3→3→8。要求合并为一条有序链表，扩展到任意 k 条，避免反复全表扫描选最小值。\n（原创改编；题型来源：LeetCode #23 Merge k Sorted Lists，官方原题：https://leetcode.com/problems/merge-k-sorted-lists/）",
    "referenceAnswer": "1→2→3→3→4→7→8→9→10。小根堆存每条非空链表的当前头节点，用链表编号作为同值比较的第二键。弹出最小头，接到结果链尾，若有后继则压入堆。N 为总节点数，时间 O(N log k)（k≥2），额外空间 O(k)。",
    "hint": "未归并各表的最小值一定在各自表头。",
    "itemType": "解答",
    "difficulty": "困难",
    "examMethod": "树与堆"
  },
  {
    "unit": "LeetCode 算法进阶",
    "source": "leetcode-adapted-v1",
    "concept": "树与堆",
    "prompt": "二叉树按层序给出 [2,-6,5,null,4,3,-2]。允许选择任意两个节点之间的不重复路径（也允许只含一个节点），路径收益是路径上节点值之和。求最大收益，并解释为什么递归不能向父节点返回左右两条分支。\n（原创改编；题型来源：LeetCode #124 Binary Tree Maximum Path Sum，官方原题：https://leetcode.com/problems/binary-tree-maximum-path-sum/）",
    "referenceAnswer": "10，路径 3→5→2（收益10）。递归 gain(node)：l=max(0,gain(left)),r=max(0,gain(right))；全局 best=max(best,node.val+l+r)；向父节点只返回 node.val+max(l,r)，否则形成分叉而非路径。best 初值负无穷，空子树增益0。时间 O(n)，空间 O(h) 递归栈。",
    "hint": "节点可作为路径的最高点连接左右分支，但向上延续时只能保留一条。",
    "itemType": "解答",
    "difficulty": "困难",
    "examMethod": "树与堆"
  },
  {
    "unit": "LeetCode 算法进阶",
    "source": "leetcode-adapted-v1",
    "concept": "树与堆",
    "prompt": "实时读入测量序列 [8,2,10,4,6]。每次插入后立即输出当前中位数；偶数个取中间两数平均。设计数据结构，要求插入 O(log n)、查询 O(1)。\n（原创改编；题型来源：LeetCode #295 Find Median from Data Stream，官方原题：https://leetcode.com/problems/find-median-from-data-stream/）",
    "referenceAnswer": "[8,5,8,6,6]。维护小半部分大根堆 L、大半部分小根堆 R，保证 max(L)≤min(R)，且 L 的大小等于 R 或比 R 多1。按与 L 顶比较插入并移堆顶恢复平衡；奇数取 L 顶，偶数取两堆顶平均。插入 O(log n)，查询 O(1)，空间 O(n)。",
    "hint": "始终维护排序后两半的边界值，不必保存完整排序。",
    "itemType": "解答",
    "difficulty": "困难",
    "examMethod": "树与堆"
  }
].map(Object.freeze));
