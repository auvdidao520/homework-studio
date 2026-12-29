// 原创合成教学题，不包含任何学生数据。展示与检索仅使用静态教学材料。
export const PYTHON_BANK_UNIT = 'Python 嵌套循环';
export const PYTHON_BANK_SOURCE = 'synthetic-python-v1';
const groups = [
  [
    "基础",
    [
      [
        "循环次数",
        "阅读代码，写出 print 被执行的次数，并解释内层循环为什么会重新开始：\nfor i in range(3):\n    for j in range(2):\n        print(i, j)",
        "6 次；外层 3 轮，每轮重新执行完整内层 range(2)，所以 3×2=6。",
        "区分外层轮数与每轮内层次数。"
      ],
      [
        "执行顺序",
        "矩阵 a=[[2,5,1],[8,3,4]]。按下面程序的实际顺序写出输出（每组一行）：\nfor j in range(3):\n    for i in range(2):\n        print(a[i][j])",
        "2、8、5、3、1、4（每个数字一行）。外层列索引先固定，内层遍历行。",
        "不要默认所有二维遍历都是逐行。"
      ],
      [
        "range边界",
        "程序想访问矩阵 a=[[2,4],[1,3,5],[]] 的每个元素，但第三行为空。填写内层 range 的正确参数，并写出输出顺序：\nfor i in range(len(a)):\n    for j in range(__):\n        print(a[i][j])",
        "len(a[i])；依次输出 2、4、1、3、5。空行的 range(0) 不执行。",
        "内层长度取当前行，不是整个矩阵的行数。"
      ],
      [
        "累加器",
        "写出最终输出，并给出每一行处理结束时 s 的数值：\na = [[2,-1,4],[0,3,-2]]\ns = 0\nfor row in a:\n    for x in row:\n        if x > 0:\n            s += x\nprint(s)",
        "9；第一行结束 s=6，第二行结束 s=9。0 和负数不计入。",
        "只在条件满足时更新累加器，并观察初始化位置。"
      ],
      [
        "缩进作用域",
        "下列代码原意是统计每行偶数个数，但输出结果包含前面各行的累计值。写出原输出并改正缩进：\na = [[1,2,4],[3,6],[5]]\nc = 0\nfor row in a:\n    for x in row:\n        if x % 2 == 0:\n            c += 1\n    print(c)",
        "原输出 2、3、3。将 c=0 移入外层循环体开头、内层循环之前，正确输出 2、1、0。",
        "想得到每行统计量，就要在每一行重新初始化。"
      ],
      [
        "变量依赖",
        "程序只枚举上三角区域（包含主对角线）。写出访问位置 (i,j) 的顺序以及访问次数：\nfor i in range(3):\n    for j in range(i,3):\n        print(i,j)",
        "(0,0)、(0,1)、(0,2)、(1,1)、(1,2)、(2,2)；6 次。",
        "固定 i，观察 j 的起点如何变化。"
      ],
      [
        "循环控制",
        "对 a=[[0,2,9],[4,0],[0,0]]，写出输出，并解释为何不会输出 9：\nfor row in a:\n    for x in row:\n        if x == 0:\n            continue\n        print(x)\n        break",
        "2、4（各一行）。continue 跳过零；第一次找到非零值后 break 退出所在行的内层循环。",
        "分别追踪每一行中 continue 和 break 的作用。"
      ],
      [
        "分行输出",
        "写出下列字符矩阵的完整输出，并说明为什么每行恰有 4 个字符：\nfor i in range(3):\n    for j in range(4):\n        print('X' if i == j else '.',end='')\n    print()",
        "X...\n.X..\n..X.；内层每次打印一个字符，外层末尾单独换行。",
        "逐行标记 i==j 的位置。"
      ]
    ]
  ],
  [
    "中等",
    [
      [
        "变量依赖",
        "某教室按行记录座位：a=[[1,0,1],[1,1,0],[0,1,1]]，1表示有人。请只统计主对角线右侧（不含主对角线）有人座位的个数，写嵌套循环并给出结果。",
        "c=0\nfor i in range(len(a)):\n    for j in range(i+1,len(a[i])):\n        c+=a[i][j]\n结果为 1（位置(0,2)）。",
        "内层从 i+1 开始；不要遍历下三角和主对角线。"
      ],
      [
        "累加器",
        "矩阵 a=[[3,1,2],[-1,6,2],[4,0,1]]。编写嵌套循环求每行元素和，返回最大行和及其最小行索引（索引从0开始）。说明同分处理。",
        "best=None\nbest_i=None\nfor i in range(len(a)):\n    s=0\n    for x in a[i]:\n        s+=x\n    if best is None or s>best:\n        best,best_i=s,i\n输出 (7,1)。行和为6、7、5；严格大于才更新，保留首个最大值。",
        "区分每行局部累加器与全局最优值，不能初始化为0。"
      ],
      [
        "循环控制",
        "给定顺序递增的数组 a=[1,3,4,7,9]。枚举 i<j 且 a[i]+a[j]≤9 的所有数对；利用单调性让不必要的内层循环提前结束，写代码及结果。",
        "for i in range(len(a)):\n    for j in range(i+1,len(a)):\n        if a[i]+a[j]>9:\n            break\n        print(a[i],a[j])\n(1,3)、(1,4)、(1,7)、(3,4)；固定 i 后 j 增大时两数之和递增。",
        "找到第一个超出上限的 j 后，可以结束本次内层循环。"
      ],
      [
        "range边界",
        "对可能长宽不等的非空矩形网格 a=[[1,0,1,1],[0,1,1,0]]。求所有相邻水平元素同为1的相邻对数，写循环和结果。每个相邻对只计一次。",
        "c=0\nfor i in range(len(a)):\n    for j in range(len(a[i])-1):\n        if a[i][j]==1 and a[i][j+1]==1:\n            c+=1\n答案 2：首行(2,3)、第二行(1,2)，列索引从0开始。",
        "访问 j+1 时，内层索引的最大值必须比最后一个列索引小1。"
      ],
      [
        "缩进作用域",
        "代码意图按列输出 2×3 矩阵的转置，但同时存在行列边界和换行缩进错误。逐项修复并写出正确输出：\na=[[1,2,3],[4,5,6]]\nfor j in range(len(a)):\n    for i in range(len(a[0])):\n        print(a[i][j],end=' ')\n        print()",
        "外层 j 应为 range(len(a[0]))；内层 i 应为 range(len(a))；print() 应位于内层结束后、外层内部。正确三行：1 4\n2 5\n3 6。原代码可能访问 a[2] 导致 IndexError。",
        "转置时输出行对应原矩阵的列，输出列对应原矩阵的行。"
      ],
      [
        "执行顺序",
        "给出程序输出的精确坐标顺序，并说明蛇形访问是怎样产生的：\na=[[1,2,3],[4,5,6],[7,8,9]]\nfor i in range(3):\n    js=range(3) if i%2==0 else range(2,-1,-1)\n    for j in js:\n        print(i,j,a[i][j])",
        "(0,0,1)、(0,1,2)、(0,2,3)、(1,2,6)、(1,1,5)、(1,0,4)、(2,0,7)、(2,1,8)、(2,2,9)。奇数行反向遍历。",
        "range 的 stop 不包含在内；负步长时注意终点是 -1。"
      ],
      [
        "分行输出",
        "输入正整数 n≥3，编程输出 n×n 字符方阵，仅边框及两条对角线为 #，其他位置为 .。写出 n=5 的结果；重复交点只输出一个字符。",
        "for i in range(n):\n    for j in range(n):\n        on=i in (0,n-1) or j in (0,n-1) or i==j or i+j==n-1\n        print('#' if on else '.',end='')\n    print()\n#####\n##.##\n#.#.#\n##.##\n#####",
        "每一格只做一次是否属于边框或对角线的判断。"
      ],
      [
        "循环次数",
        "对于 n=6，给出内层条件被检查多少次、成功计数多少次，并写出一般 n 时条件检查次数：\nc=0\nfor i in range(n):\n    for j in range(i+1,n):\n        if (i+j)%3==0:\n            c+=1",
        "检查15次；成功5次：(0,3),(1,2),(1,5),(2,4),(4,5)。一般检查 n(n−1)/2 次。",
        "分别统计枚举的无序下标对数和条件成立的对数。"
      ]
    ]
  ],
  [
    "困难",
    [
      [
        "循环次数",
        "矩阵 a 含 m 行 n 列。要求对每个原本为 1 的单元格，把所在行列都标记（输出新矩阵，不能让新增的1继续传播）。分析朴素逐个1扫描所在行列的最坏复杂度，设计 O(mn) 两次嵌套扫描并给出 a=[[0,1,0],[0,0,0],[1,0,0]] 的结果。",
        "朴素最坏 O(mn(m+n))。R=set();C=set()\nfor i in range(m):\n    for j in range(n):\n        if a[i][j]==1:\n            R.add(i); C.add(j)\nb=[]\nfor i in range(m):\n    row=[]\n    for j in range(n):\n        row.append(int(i in R or j in C))\n    b.append(row)\nR={0,2}, C={0,1}，结果 [[1,1,1],[1,1,0],[1,1,1]]；使用集合均摊 O(1) 查询，两次遍历 O(mn)，额外标签空间 O(m+n)，另需输出 O(mn)。",
        "先收集不变的触发条件，再计算新状态。不要原地级联。"
      ],
      [
        "循环控制",
        "排序数组 a=[1,2,4,5,8,10]。要求计数 i<j 且 a[i]+a[j]≤10，不得逐对遍历。给出 O(n) 双指针算法、推导与结果。",
        "l=0;r=len(a)-1;c=0\nwhile l<r:\n    if a[l]+a[r]<=10:\n        c+=r-l\n        l+=1\n    else:\n        r-=1\n结果8：以1开头4对、以2开头3对、以4开头1对、以5开头0对，共8。每次成功可一次计入 j=l+1...r 的所有对，失败时最大端 r 与剩余最小端 l 也超限，必不能与任何其他元素配对。",
        "排序使比较结果具有单调性；一次消除一整批候选对。"
      ],
      [
        "变量依赖",
        "给定正整数 n，枚举满足 1≤a<b<c≤n 且 a+b=c 的三元组。先说明三层枚举复杂度，再设计两层循环、避免遍历 c，并列出 n=7 的全部结果。",
        "朴素 Θ(n³)；对每个 a<b 直接令 c=a+b：\nfor a in range(1,n):\n    for b in range(a+1,n):\n        c=a+b\n        if c>n:\n            break\n        print(a,b,c)\n时间 O(n²)。n=7： (1,2,3),(1,3,4),(1,4,5),(1,5,6),(1,6,7),(2,3,5),(2,4,6),(2,5,7),(3,4,7)。",
        "第三个变量已由前两个唯一决定。固定 a 后 b 单调增加，超出 n 可 break。"
      ],
      [
        "累加器",
        "矩形网格 a=[[2,-3,4],[-1,5,-2],[3,0,1]]。求所有 2×2 连续子矩阵中元素和最大的一个，输出其左上角索引及和；并为一般 k×k 子矩阵说明如何用二维前缀和使每个窗口求和 O(1)。",
        "4 个窗口的和分别为3、4、7、4；最大 7，左上角(1,0)。令 P[i+1][j+1]=a[i][j]+P[i][j+1]+P[i+1][j]-P[i][j]，P 的第0行列全为0。窗口(i,j)和=P[i+k][j+k]-P[i][j+k]-P[i+k][j]+P[i][j]；预处理 O(mn)，每窗 O(1)。",
        "枚举窗口左上角时行、列分别最多到 m−k、n−k；重叠区域减了两次需补回。"
      ],
      [
        "缩进作用域",
        "程序试图复制二维矩阵再将每行逆序，却创建了共享行对象。指出错误，写出实际结果与修正：\na=[[1,2],[3,4]]\nb=[[0]*2]*2\nfor i in range(2):\n    for j in range(2):\n        b[i][j]=a[i][1-j]\nprint(b)",
        "实际 [[4,3],[4,3]]，因为两行引用同一列表；应改为 b=[[0]*2 for _ in range(2)]（或每轮外层创建新行），正确 [[2,1],[4,3]]。",
        "二维容器的行要独立创建；嵌套循环并不能消除别名。"
      ],
      [
        "执行顺序",
        "给定非空矩形 a=[[1,2,3],[4,5,6],[7,8,9]]，不修改 a，按层顺时针遍历所有元素。设计处理任意 m×n 的循环边界，避免单行或单列重复，给出示例顺序。",
        "维护 top,bottom,left,right。每层扫描并收缩边界：\nwhile top<=bottom and left<=right:\n    for j in range(left,right+1):\n        out.append(a[top][j])\n    top+=1\n    for i in range(top,bottom+1):\n        out.append(a[i][right])\n    right-=1\n    if top<=bottom:\n        for j in range(right,left-1,-1):\n            out.append(a[bottom][j])\n        bottom-=1\n    if left<=right:\n        for i in range(bottom,top-1,-1):\n            out.append(a[i][left])\n        left+=1\n初始 top=left=0，bottom=m-1，right=n-1，out=[]。时间 O(mn)。示例 1,2,3,6,9,8,7,4,5。",
        "每扫完一个边界要收缩它；末尾两个边必须检查是否仍存在。"
      ],
      [
        "分行输出",
        "编写函数 rotate(a) 将非空 m×n 字符网格顺时针旋转90°，返回新二维列表，不能使用 zip 或切片反转。示例 a=[['A','B','C'],['D','E','F']]，给出输出和复杂度。",
        "def rotate(a):\n    m,n=len(a),len(a[0])\n    b=[]\n    for j in range(n):\n        row=[]\n        for i in range(m-1,-1,-1):\n            row.append(a[i][j])\n        b.append(row)\n    return b\n输出 [['D','A'],['E','B'],['F','C']]，时间 O(mn)，输出 O(mn)。",
        "新行取原列，并从原矩阵底部向上读取。"
      ],
      [
        "range边界",
        "给定 n×n 矩阵 a，用原地交换把矩阵转置，禁止另建同尺寸矩阵。写出嵌套循环和访问区间，证明不会把已交换元素再换回来；对于 a=[[1,2,3],[4,5,6],[7,8,9]] 写结果。",
        "for i in range(len(a)):\n    for j in range(i+1,len(a)):\n        a[i][j],a[j][i]=a[j][i],a[i][j]\n结果 [[1,4,7],[2,5,8],[3,6,9]]。每个无序的不同下标对仅在 i<j 时访问一次；对角线不动。交换 n(n−1)/2 次，时间 Θ(n²)，额外 O(1)。",
        "每一对对称位置只需交换一次；将矩阵划分为对角线、上三角、下三角。"
      ]
    ]
  ]
];
export const PYTHON_NESTED_LOOP_SEED = Object.freeze(groups.flatMap(([difficulty,rows])=>rows.map(([concept,prompt,referenceAnswer,hint])=>Object.freeze({unit:PYTHON_BANK_UNIT,source:PYTHON_BANK_SOURCE,concept,prompt,referenceAnswer,hint,itemType:'解答',difficulty,examMethod:difficulty==='困难'?concept:null}))));
