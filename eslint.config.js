export default [
    {
        // 插件由第三方开发，使用各自的代码风格，不纳入框架静态检查。
        ignores: ['node_modules/**', 'data/**', 'config/**', 'temp/**', 'plugins/**'],
    },
    {
        files: ['**/*.js'],
        ignores: ['node_modules/**', 'data/**', 'config/**', 'temp/**', 'plugins/**'],
        languageOptions: {
            ecmaVersion: 'latest',
            sourceType: 'module',
        },
        rules: {
            /**
             * 未使用的变量必须报错
             *
             * 没开这条时，删掉某个函数后残留的 import 会一直留着，
             * 读代码的人会以为它还在被使用。`args: 'none'` 是为了不误报
             * 接口占位参数（如 `callAction(_request)`）。
             */
            'no-unused-vars': ['error', { args: 'none', caughtErrors: 'none', varsIgnorePattern: '^_' }],

            /**
             * for 循环体必须是大括号
             *
             * 三种 for 都覆盖：普通 for、for...of、for...in。
             * 属性选择器精确匹配「循环体不是块语句」的节点，
             * 不会波及 if / while / else。
             */
            'no-restricted-syntax': [
                'error',
                {
                    selector:
                        'ForStatement[body.type!="BlockStatement"], ' +
                        'ForOfStatement[body.type!="BlockStatement"], ' +
                        'ForInStatement[body.type!="BlockStatement"]',
                    message: 'for 循环体必须使用大括号',
                },
            ],
        },
    },
];
